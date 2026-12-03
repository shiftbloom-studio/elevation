"""Build and publish immutable Austria 1 m elevation releases from Mapterhorn."""

import argparse
import base64
from collections import OrderedDict
from concurrent.futures import ProcessPoolExecutor
from dataclasses import dataclass
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import urllib.request

import numpy as np
import rasterio
from rasterio.windows import Window


SOURCE_URL = "https://download.mapterhorn.com/sources/at1.tar"
SOURCE_MIRROR = "https://data.source.coop/mapterhorn/mapterhorn/sources/at1.tar"
ARCHIVE_BYTES = 117_623_275_520
ARCHIVE_MD5 = "5fb10eee3b3141d1432617222f2ca42c"
ARCHIVE_ETAG = '"4f9f6246901bfbd44e7ba73cc7099d10-7011"'
USER_AGENT = "shiftbloom-elevation-offline-import/1.0"
VERTICAL_DATUM = "EPSG:9274"
NATIONAL_RELEASE = "at1-2025-v1"
SAMPLE_RELEASE = "at1-vienna-sample-v1"
BLOCK_SIZE = 256
SOURCE_NODATA = -9999
SAMPLE_BOUNDS = (18_723, 10_967, 18_732, 10_976)
RASTER_ENV = {
    "GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR",
    "GDAL_PAM_ENABLED": "NO",
    "GDAL_HTTP_TIMEOUT": "30",
    "GDAL_HTTP_MAX_RETRY": "4",
    "GDAL_HTTP_RETRY_DELAY": "1",
    "GDAL_HTTP_USERAGENT": USER_AGENT,
    "GDAL_CACHEMAX": 128 * 1024 * 1024,
}


@dataclass(frozen=True)
class Rectangle:
    left: int
    bottom: int
    right: int
    top: int

    def intersect(self, other):
        bounds = Rectangle(
            max(self.left, other.left), max(self.bottom, other.bottom),
            min(self.right, other.right), min(self.top, other.top),
        )
        if bounds.left < bounds.right and bounds.bottom < bounds.top:
            return bounds
        return None

    def window_for(self, bounds):
        return Window(
            bounds.left - self.left,
            self.top - bounds.top,
            bounds.right - bounds.left,
            bounds.top - bounds.bottom,
        )


@dataclass(frozen=True)
class Raster:
    path: str
    bounds: Rectangle


def archive_md5(path):
    if path.stat().st_size != ARCHIVE_BYTES:
        raise ValueError(f"Expected a {ARCHIVE_BYTES:,}-byte Mapterhorn at1 archive")
    with path.open("rb") as source:
        digest = hashlib.file_digest(source, lambda: hashlib.md5(usedforsecurity=False))
    if digest.hexdigest() != ARCHIVE_MD5:
        raise ValueError(f"The archive MD5 did not match Mapterhorn's {ARCHIVE_MD5}")


def command(*args):
    subprocess.run(args, check=True)


def download_archive(path, mirror):
    if path.exists():
        archive_md5(path)
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    partial = path.with_suffix(path.suffix + ".part")
    if not partial.exists() or partial.stat().st_size != ARCHIVE_BYTES:
        command(
            "curl", "--fail", "--location", "--proto", "=https", "--retry", "4",
            "--retry-delay", "2", "--connect-timeout", "30", "--continue-at", "-",
            "--user-agent", USER_AGENT, "--header", f"If-Match: {ARCHIVE_ETAG}",
            "--output", str(partial), SOURCE_MIRROR if mirror else SOURCE_URL,
        )
    archive_md5(partial)
    partial.replace(path)


def subfile(offset, size, archive):
    return f"/vsisubfile/{offset}_{size},{archive}"


def local_rasters(archive):
    with tarfile.open(archive, "r:") as source:
        members = sorted(
            (member for member in source if member.isreg() and member.name.startswith("files/")
             and member.name.endswith(".tif")),
            key=lambda member: member.name,
        )
    if not members:
        raise ValueError("The source archive has no terrain GeoTIFFs")
    return [subfile(member.offset_data, member.size, archive) for member in members]


def inspect_raster(path):
    with rasterio.open(path, driver="GTiff") as source:
        transform = source.transform
        left = transform.c + 0.5
        top = transform.f + 0.5
        if (
            source.crs is None or source.crs.to_epsg() != 3035
            or source.count != 1 or source.dtypes != ("float32",)
            or source.nodata != SOURCE_NODATA or source.scales != (1.0,) or source.offsets != (0.0,)
            or (transform.a, transform.b, transform.d, transform.e) != (1.0, 0.0, 0.0, -1.0)
            or left != int(left) or top != int(top)
        ):
            raise ValueError(f"Unexpected source grid or encoding in {path}")
        bounds = Rectangle(int(left), int(top) - source.height, int(left) + source.width, int(top))
        return Raster(path, bounds)


class RasterReaders:
    def __init__(self):
        self.readers = OrderedDict()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        for reader in self.readers.values():
            reader.close()

    def get(self, path):
        if path in self.readers:
            self.readers.move_to_end(path)
        else:
            if len(self.readers) >= 16:
                _, oldest = self.readers.popitem(last=False)
                oldest.close()
            self.readers[path] = rasterio.open(path, driver="GTiff")
        return self.readers[path]


def sample_block(tile_x, tile_y, rasters, readers):
    left = tile_x * BLOCK_SIZE
    bottom = tile_y * BLOCK_SIZE
    bounds = Rectangle(left, bottom, left + BLOCK_SIZE, bottom + BLOCK_SIZE)
    block = np.full((BLOCK_SIZE, BLOCK_SIZE), np.nan, dtype="<f4")
    for raster in rasters:
        overlap = bounds.intersect(raster.bounds)
        if overlap is None:
            continue
        data = readers.get(raster.path).read(1, window=raster.bounds.window_for(overlap))
        output = block[bounds.window_for(overlap).toslices()]
        valid = np.isfinite(data) & (data != SOURCE_NODATA)
        # A few 50 km source sheets share a boundary cell. The first valid value
        # in source filename order owns that cell, and can fill its neighbor's NoData.
        np.copyto(output, data, where=valid & np.isnan(output), casting="equiv")
    return block


def atomic_write(path, data):
    partial = path.with_name(f"{path.name}.{os.getpid()}.part")
    partial.write_bytes(data)
    partial.replace(path)


def build_stripe(job):
    output, bounds, rasters, first_y, last_y, remote = job
    env = dict(RASTER_ENV)
    if remote:
        env["GDAL_HTTP_HEADERS"] = f"If-Match: {ARCHIVE_ETAG}"
    with rasterio.Env(**env), RasterReaders() as readers:
        written = []
        for tile_y in range(first_y, last_y):
            bottom = tile_y * BLOCK_SIZE
            row_sources = [r for r in rasters if r.bounds.bottom < bottom + BLOCK_SIZE and r.bounds.top > bottom]
            for tile_x in range(bounds.left, bounds.right):
                # Avoid allocations and directory probes for the many blocks outside every sheet.
                left = tile_x * BLOCK_SIZE
                sources = [r for r in row_sources if r.bounds.left < left + BLOCK_SIZE and r.bounds.right > left]
                if not sources:
                    continue
                path = output / "tiles" / str(tile_x) / f"{tile_y}.f32.gz"
                if not path.exists():
                    block = sample_block(tile_x, tile_y, sources, readers)
                    if not np.isfinite(block).any():
                        continue
                    path.parent.mkdir(parents=True, exist_ok=True)
                    atomic_write(path, gzip.compress(block.tobytes(order="C"), compresslevel=3, mtime=0))
                written.append((tile_x, tile_y))
    return written


def native_block_bounds(rasters):
    return Rectangle(
        min(r.bounds.left for r in rasters) // BLOCK_SIZE,
        min(r.bounds.bottom for r in rasters) // BLOCK_SIZE,
        (max(r.bounds.right for r in rasters) - 1) // BLOCK_SIZE + 1,
        (max(r.bounds.top for r in rasters) - 1) // BLOCK_SIZE + 1,
    )


def make_manifest(release, scope, bounds, tiles):
    width = bounds.right - bounds.left
    height = bounds.top - bounds.bottom
    coverage = bytearray((width * height + 7) // 8)
    for x, y in tiles:
        index = (y - bounds.bottom) * width + x - bounds.left
        coverage[index // 8] |= 1 << (index % 8)
    return {
        "schema": 1,
        "dataset": "at1",
        "release": release,
        "verticalDatum": VERTICAL_DATUM,
        "scope": scope,
        "minTileX": bounds.left,
        "minTileY": bounds.bottom,
        "width": width,
        "height": height,
        "coverage": base64.b64encode(coverage).decode("ascii"),
    }


def json_bytes(value):
    return (json.dumps(value, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")


def build(output, release, workers, archive=None):
    scope = "sample" if archive is None else "national"
    output = output / release
    completed = output / "manifest.json"
    if completed.exists():
        verify_local_release(output, scope)
        print(f"Verified completed {scope} release at {output}")
        return

    env = dict(RASTER_ENV)
    if archive is None:
        paths = vienna_rasters()
        env["GDAL_HTTP_HEADERS"] = f"If-Match: {ARCHIVE_ETAG}"
    else:
        archive_md5(archive)
        paths = local_rasters(archive.resolve())
    with rasterio.Env(**env):
        rasters = [inspect_raster(path) for path in paths]

    bounds = Rectangle(*SAMPLE_BOUNDS) if scope == "sample" else native_block_bounds(rasters)
    output.mkdir(parents=True, exist_ok=True)
    config = json_bytes({"schema": 1, "scope": scope, "sourceMd5": ARCHIVE_MD5, "bounds": vars(bounds)})
    marker = output / ".build.json"
    if marker.exists():
        if marker.read_bytes() != config:
            raise ValueError(f"Build configuration changed for {output}. Use a new release.")
    else:
        if any(output.iterdir()):
            raise ValueError(f"Output {output} contains unrelated files. Use a new release.")
        atomic_write(marker, config)

    jobs = [
        (output, bounds, rasters, y, min(y + 16, bounds.top), archive is None)
        for y in range(bounds.bottom, bounds.top, 16)
    ]
    tiles = []
    if workers == 1:
        for job in jobs:
            tiles.extend(build_stripe(job))
    else:
        with ProcessPoolExecutor(max_workers=workers) as pool:
            for count, stripe in enumerate(pool.map(build_stripe, jobs), 1):
                tiles.extend(stripe)
                if count % 10 == 0:
                    print(f"Built {count}/{len(jobs)} stripes, {len(tiles):,} terrain blocks", flush=True)
    if not tiles:
        raise ValueError("The import produced no terrain data")
    manifest = make_manifest(release, scope, bounds, tiles)
    atomic_write(completed, json_bytes(manifest))
    print(f"Built {len(tiles):,} terrain blocks at {output}")


def verify_local_release(path, expected_scope):
    manifest = json.loads((path / "manifest.json").read_bytes())
    if (
        manifest["schema"] != 1 or manifest["dataset"] != "at1" or manifest["release"] != path.name
        or manifest["scope"] != expected_scope or manifest["verticalDatum"] != VERTICAL_DATUM
    ):
        raise ValueError("The release manifest does not match the requested import")
    width, height = manifest["width"], manifest["height"]
    coverage = base64.b64decode(manifest["coverage"], validate=True)
    if width <= 0 or height <= 0 or len(coverage) != (width * height + 7) // 8:
        raise ValueError("Invalid coverage bitset")
    expected_count = sum(byte.bit_count() for byte in coverage)
    count = 0
    for tile in (path / "tiles").glob("*/*.f32.gz"):
        tile_x = int(tile.parent.name)
        tile_y = int(tile.name.removesuffix(".f32.gz"))
        if tile.parent.name != str(tile_x) or tile.name != f"{tile_y}.f32.gz":
            raise ValueError(f"Invalid block filename: {tile}")
        x = tile_x - manifest["minTileX"]
        y = tile_y - manifest["minTileY"]
        index = y * width + x
        if not (0 <= x < width and 0 <= y < height and coverage[index // 8] & (1 << (index % 8))):
            raise ValueError(f"Block is absent from the coverage bitset: {tile}")
        count += 1
    if not count or count != expected_count:
        raise ValueError(f"Expected {expected_count:,} terrain blocks but found {count:,}")


def publish(release_path, remote, archive):
    scope = "sample" if release_path.name == SAMPLE_RELEASE else "national"
    verify_local_release(release_path, scope)
    if ":" not in remote or remote.endswith(":"):
        raise ValueError("Supply an rclone destination with a bucket, for example elevation:shiftbloom-elevation-at1")
    remote = remote.rstrip("/")
    destination = f"{remote}/{release_path.name}"
    manifest_path = release_path / "manifest.json"
    manifest_key = f"{destination}/manifest.json"
    remote_manifest = subprocess.run(["rclone", "lsjson", "--stat", manifest_key], capture_output=True)
    if remote_manifest.returncode == 0:
        stat = json.loads(remote_manifest.stdout)
        # Object stores expose absent paths as virtual directories.
        if not stat["IsDir"]:
            expected = manifest_path.read_bytes()
            if stat["Size"] != len(expected) or subprocess.check_output(
                ["rclone", "cat", "--count", str(len(expected) + 1), manifest_key],
            ) != expected:
                raise ValueError("A different manifest already exists at the remote release prefix")
    elif remote_manifest.returncode not in (3, 4):
        raise RuntimeError(f"Cannot inspect the remote release: {remote_manifest.stderr.decode(errors='replace')}")

    if scope == "national":
        if archive is None:
            raise ValueError("National publication requires --archive to preserve the original source")
        archive_md5(archive)
        archive_key = f"{remote}/sources/at1/{ARCHIVE_MD5}.tar"
        command("rclone", "copyto", str(archive), archive_key, "--immutable", "--checksum", "--progress")
        hashes = subprocess.check_output(["rclone", "md5sum", archive_key], text=True)
        if not hashes.startswith(f"{ARCHIVE_MD5} "):
            raise ValueError("The published source archive MD5 does not match the original")
    elif archive is not None:
        raise ValueError("Supply --archive only for national publication")

    tiles_path = str(release_path / "tiles")
    command("rclone", "copy", tiles_path, f"{destination}/tiles", "--immutable", "--checksum", "--include", "*.f32.gz",
            "--transfers", "32", "--checkers", "32", "--progress")
    command("rclone", "check", tiles_path, f"{destination}/tiles", "--download", "--include", "*.f32.gz",
            "--checkers", "32", "--progress")
    command("rclone", "copyto", str(manifest_path), manifest_key, "--immutable", "--checksum")


def vienna_rasters():
    request = urllib.request.Request(SOURCE_MIRROR, method="HEAD", headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=30) as response:
        if response.headers.get("ETag") != ARCHIVE_ETAG or response.headers.get("Content-Length") != str(ARCHIVE_BYTES):
            raise ValueError("The sample archive changed. Refresh the pinned TIFF offsets before importing.")
    offsets = json.loads(Path(__file__).with_name("vienna-source.json").read_bytes())
    return [subfile(offset, size, f"/vsicurl/{SOURCE_MIRROR}") for offset, size in offsets]


def release_name(value):
    if not re.fullmatch(r"at1-[a-z0-9]+(?:-[a-z0-9]+)*", value) or len(value) > 64:
        raise argparse.ArgumentTypeError("Use an at1 release name of up to 64 lowercase letters, digits, and hyphens")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    download = commands.add_parser("download", help="Download and verify the original 109.5 GiB at1 archive")
    download.add_argument("--archive", type=Path, default=Path(".data/source/at1.tar"))
    download.add_argument("--mirror", action="store_true", help="Use the Source Cooperative mirror")
    sample = commands.add_parser("sample", help="Build a real Vienna sample using small HTTP range reads")
    sample.add_argument("--output", type=Path, default=Path(".data"))
    national = commands.add_parser("national", help="Build all of Austria from a verified local archive")
    national.add_argument("--archive", type=Path, default=Path(".data/source/at1.tar"))
    national.add_argument("--output", type=Path, default=Path(".data"))
    national.add_argument("--release", type=release_name, default=NATIONAL_RELEASE)
    national.add_argument("--workers", type=int, choices=range(1, 17), default=min(4, os.cpu_count() or 1), metavar="1–16")
    upload = commands.add_parser("publish", help="Upload, verify, then publish the release manifest")
    upload.add_argument("release_path", type=Path)
    upload.add_argument("--remote", required=True)
    upload.add_argument("--archive", type=Path)
    args = parser.parse_args()
    if args.action == "download":
        download_archive(args.archive, args.mirror)
        print(f"Verified Mapterhorn source at {args.archive}")
    elif args.action == "sample":
        build(args.output, SAMPLE_RELEASE, 1)
    elif args.action == "national":
        if args.release == SAMPLE_RELEASE:
            parser.error("The national release must use a separate release name")
        build(args.output, args.release, args.workers, args.archive)
    else:
        publish(args.release_path, args.remote, args.archive)


if __name__ == "__main__":
    main()
