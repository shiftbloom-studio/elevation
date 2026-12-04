"""Build and verify independent R2 shards of the pinned Austria terrain release."""

import argparse
import base64
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from dataclasses import dataclass
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request


HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE if (HERE / "import_at1.py").is_file() else HERE.parent / "scripts" / "data"))
INDEX_SHA256 = "dffb2ff1c71a5f8729389700de86ab0586478f284776f59099ae228758b18231"
ARCHIVE_BYTES = 117_623_275_520
ARCHIVE_ETAG = '"4f9f6246901bfbd44e7ba73cc7099d10-7011"'
SOURCES = (
    "https://s3.us-west-2.amazonaws.com/us-west-2.opendata.source.coop/mapterhorn/mapterhorn/sources/at1.tar",
    "https://data.source.coop/mapterhorn/mapterhorn/sources/at1.tar",
    "https://download.mapterhorn.com/sources/at1.tar",
)
TILE_SIZE = 256
MAX_TILE_BYTES = TILE_SIZE * TILE_SIZE * 4 + 1024
SHARD_WIDTH = 192
SHARD_HEIGHT = 128
REMOTE = "elevation:elevation-at"
TIFF_NAME = re.compile(r"files/ALS_DTM_CRS3035RES50000mN(\d+)E(\d+)_tile_(\d+)_(\d+)\.tif")


@dataclass(frozen=True)
class Rectangle:
    left: int
    bottom: int
    right: int
    top: int

    @property
    def width(self):
        return self.right - self.left

    @property
    def height(self):
        return self.top - self.bottom

    def intersects(self, other):
        return self.left < other.right and self.right > other.left and self.bottom < other.top and self.top > other.bottom


@dataclass(frozen=True)
class Source:
    name: str
    offset: int
    size: int
    bounds: Rectangle


@dataclass(frozen=True)
class Shard:
    bounds: Rectangle
    sources: tuple[Source, ...]

    @property
    def name(self):
        return f"{self.bounds.left}-{self.bounds.bottom}"

    @property
    def disk_bytes(self):
        return sum(source.size for source in self.sources) + self.bounds.width * self.bounds.height * MAX_TILE_BYTES


def index_sources(path):
    rows = [json.loads(line) for line in path.read_text(encoding="utf-8-sig").splitlines()]
    canonical = json.dumps(rows, ensure_ascii=True, separators=(",", ":")).encode("ascii")
    if hashlib.sha256(canonical).hexdigest() != INDEX_SHA256:
        raise ValueError("The source index does not match the pinned at1 archive.")
    sources = []
    for name, offset, size, _ in sorted(rows):
        match = TIFF_NAME.fullmatch(name)
        if match is None:
            continue
        north, east, x, y = map(int, match.groups())
        left, top = east + x, north + 50_001 - y
        width, height = min(16_384, 50_001 - x), min(16_384, 50_001 - y)
        sources.append(Source(name, offset, size, Rectangle(left, top - height, left + width, top)))
    if len(sources) != 627:
        raise ValueError("The source index is missing normalized GeoTIFFs.")
    return sources


def plan_shards(sources):
    extent = Rectangle(
        min(s.bounds.left for s in sources) // TILE_SIZE,
        min(s.bounds.bottom for s in sources) // TILE_SIZE,
        (max(s.bounds.right for s in sources) - 1) // TILE_SIZE + 1,
        (max(s.bounds.top for s in sources) - 1) // TILE_SIZE + 1,
    )
    planned = {}
    for x in range(extent.left, extent.right, SHARD_WIDTH):
        for y in range(extent.bottom, extent.top, SHARD_HEIGHT):
            bounds = Rectangle(x, y, min(x + SHARD_WIDTH, extent.right), min(y + SHARD_HEIGHT, extent.top))
            native = Rectangle(*(value * TILE_SIZE for value in (bounds.left, bounds.bottom, bounds.right, bounds.top)))
            local = tuple(source for source in sources if source.bounds.intersects(native))
            if local:
                shard = Shard(bounds, local)
                planned[shard.name] = shard
    return extent, planned


def fetch_source(directory, source):
    path = directory / Path(source.name).name
    start, stop = source.offset, source.offset + source.size - 1
    headers = {
        "Range": f"bytes={start}-{stop}", "If-Match": ARCHIVE_ETAG,
        "Accept-Encoding": "identity", "User-Agent": "shiftbloom-elevation-cloud-import/1.0",
    }
    for attempt in range(3):
        for url in SOURCES:
            try:
                request = urllib.request.Request(url, headers=headers)
                with urllib.request.urlopen(request, timeout=60) as response:
                    if (response.status != 206 or response.headers.get("ETag") != ARCHIVE_ETAG
                            or response.headers.get("Content-Range") != f"bytes {start}-{stop}/{ARCHIVE_BYTES}"):
                        raise ValueError("Source did not return the pinned byte range")
                    remaining = source.size
                    with path.open("wb") as destination:
                        while remaining:
                            chunk = response.read(min(remaining, 1024 * 1024))
                            if not chunk:
                                raise ValueError("Source returned an incomplete byte range")
                            destination.write(chunk)
                            remaining -= len(chunk)
                        if response.read(1):
                            raise ValueError("Source returned bytes beyond the specified range")
                return path
            except (OSError, ValueError, http.client.HTTPException):
                path.unlink(missing_ok=True)
        if attempt != 2:
            time.sleep(2 ** attempt)
    raise RuntimeError(f"Could not fetch the pinned range for {source.name}")


def run_rclone(arguments, environment, operation):
    result = subprocess.run(["rclone", *arguments], env=environment, stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    if result.returncode:
        raise RuntimeError(f"R2 {operation} failed with rclone exit code {result.returncode}.")


def publish_tiles(directory, remote, release, tiles):
    from r2_release import rclone_environment

    if not tiles:
        return
    environment = rclone_environment() if "R2_BUCKET_EDIT_API_KEY" in os.environ else None
    source = str(directory / "tiles")
    target = f"{remote.rstrip('/')}/{release}/tiles"
    names = directory / "files.txt"
    paths = [f"{x}/{y}.f32.gz" for x, y in sorted(tiles)]
    names.write_text("\n".join(paths) + "\n", encoding="ascii")
    filters = ["--files-from-raw", str(names), "--no-traverse"]
    run_rclone(["copy", source, target, "--immutable", "--checksum", "--transfers", "64", "--checkers", "64", *filters],
               environment, "tile upload")
    verification = directory / "verification.txt"
    run_rclone(["check", source, target, "--one-way", "--download", "--checkers", "64",
                "--combined", str(verification), *filters],
               environment, "tile content verification")
    if set(verification.read_text(encoding="utf-8").splitlines()) != {f"= {path}" for path in paths}:
        raise ValueError("R2 verification did not confirm every tile in the shard.")


def build_shard(shard, receipt, remote, work_dir, workers):
    import rasterio
    import import_at1 as data

    if not 1 <= workers <= 4:
        raise ValueError("Use one through four workers on the GitHub runner.")
    if shutil.disk_usage(work_dir).free < shard.disk_bytes + 768 * 1024 * 1024:
        raise ValueError(f"Shard {shard.name} needs {shard.disk_bytes / 2**30:.2f} GiB plus 768 MiB of working space.")
    print(f"Shard {shard.name}: downloading {len(shard.sources)} exact source ranges.", flush=True)
    with tempfile.TemporaryDirectory(prefix=f"elevation-{shard.name}-", dir=work_dir) as temporary:
        directory = Path(temporary)
        with ThreadPoolExecutor(max_workers=workers) as pool:
            paths = list(pool.map(lambda source: fetch_source(directory, source), shard.sources))
        rasters = []
        with rasterio.Env(**data.RASTER_ENV):
            for source, path in zip(shard.sources, paths):
                raster = data.inspect_raster(str(path))
                if vars(raster.bounds) != vars(source.bounds):
                    raise ValueError(f"Unexpected native grid extent in {source.name}")
                rasters.append(raster)
        bounds = data.Rectangle(**vars(shard.bounds))
        jobs = [(directory, bounds, rasters, y, min(y + 16, bounds.top), False)
                for y in range(bounds.bottom, bounds.top, 16)]
        print(f"Shard {shard.name}: building the native elevation blocks.", flush=True)
        with ProcessPoolExecutor(max_workers=workers) as pool:
            tiles = [tile for stripe in pool.map(data.build_stripe, jobs) for tile in stripe]
        for path in paths:
            path.unlink()
        print(f"Shard {shard.name}: uploading and verifying {len(tiles):,} blocks.", flush=True)
        publish_tiles(directory, remote, data.NATIONAL_RELEASE, tiles)
        summary = data.make_manifest(data.NATIONAL_RELEASE, "national", bounds, tiles)
        receipt.parent.mkdir(parents=True, exist_ok=True)
        data.atomic_write(receipt, data.json_bytes({"shard": shard.name, "tileCount": len(tiles), **summary}))
    print(f"Shard {shard.name}: verified receipt at {receipt}.", flush=True)


def assemble_manifest(extent, planned, receipts, output):
    import import_at1 as data

    found = {}
    for path in receipts.rglob("*.json"):
        if path.stem not in planned:
            continue
        if path.stem in found:
            raise ValueError(f"Duplicate shard receipt for {path.stem}")
        found[path.stem] = json.loads(path.read_bytes())
    missing = planned.keys() - found.keys()
    if missing:
        raise ValueError(f"Missing {len(missing)} verified shard receipts: {', '.join(sorted(missing))}")
    tiles = []
    for name, shard in planned.items():
        receipt = found[name]
        bounds = shard.bounds
        identity = {"shard": name, "schema": 1, "dataset": "at1", "release": data.NATIONAL_RELEASE,
                    "scope": "national", "verticalDatum": data.VERTICAL_DATUM, "minTileX": bounds.left,
                    "minTileY": bounds.bottom, "width": bounds.width, "height": bounds.height}
        if any(receipt.get(key) != value for key, value in identity.items()):
            raise ValueError(f"Invalid manifest identity in shard receipt {name}")
        coverage = base64.b64decode(receipt["coverage"], validate=True)
        positions = bounds.width * bounds.height
        if len(coverage) != (positions + 7) // 8 or sum(byte.bit_count() for byte in coverage) != receipt["tileCount"]:
            raise ValueError(f"Invalid tile coverage in shard receipt {name}")
        tile_count = len(tiles)
        for index in range(positions):
            if coverage[index // 8] & (1 << (index % 8)):
                row, column = divmod(index, bounds.width)
                tiles.append((bounds.left + column, bounds.bottom + row))
        if len(tiles) - tile_count != receipt["tileCount"]:
            raise ValueError(f"Coverage has set padding bits in shard receipt {name}")
    if not tiles:
        raise ValueError("Verified shards contain no terrain blocks")
    bounds = data.Rectangle(**vars(extent))
    output.parent.mkdir(parents=True, exist_ok=True)
    data.atomic_write(output, data.json_bytes(data.make_manifest(data.NATIONAL_RELEASE, "national", bounds, tiles)))
    print(f"Assembled {len(tiles):,} verified tiles from {len(found)} shards into {output}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    for name in ("plan", "shard", "manifest"):
        command = commands.add_parser(name)
        command.add_argument("--index", type=Path, required=True)
        if name == "shard":
            command.add_argument("--shard", required=True)
            command.add_argument("--receipt", type=Path, required=True)
            command.add_argument("--remote", default=REMOTE)
            command.add_argument("--workers", type=int, default=4)
            command.add_argument("--work-dir", type=Path, default=Path(tempfile.gettempdir()))
        if name == "manifest":
            command.add_argument("--receipts", type=Path, required=True)
            command.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    extent, planned = plan_shards(index_sources(args.index))
    if args.action == "plan":
        print(json.dumps({"include": [{"shard": name} for name in planned]}, separators=(",", ":")))
    elif args.action == "shard":
        shard = planned.get(args.shard)
        if shard is None or args.receipt.name != f"{args.shard}.json":
            parser.error("Use a shard from plan and a receipt filename matching <shard>.json.")
        build_shard(shard, args.receipt, args.remote, args.work_dir, args.workers)
    else:
        assemble_manifest(extent, planned, args.receipts, args.output)


if __name__ == "__main__":
    main()
