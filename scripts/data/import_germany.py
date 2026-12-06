"""Pack the native Mapterhorn German terrain sheets and publish their R2 index."""

import argparse
import base64
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import csv
from io import BytesIO, StringIO
import hashlib
import json
import math
from pathlib import Path
import re
import tarfile
from tempfile import TemporaryDirectory

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session
import rasterio
from rasterio.windows import Window

from packed_raster import FIXED_HEADER, download_archive_member, pack_blocks, publish_manifest, put_immutable, r2_client, read_remote, verify_manifest
from r2_release import MANIFEST_MAX_BYTES, ReleaseError
from transfer_glo30_archive import BUCKET, MAX_INDEX_BYTES, TransferError, germany_archive, germany_sources


RELEASE = "de-mapterhorn-v1"
RASTER_PREFIX = f"{RELEASE}/rasters/"
INDEX_PREFIX = f"{RELEASE}/index/"
GRID_WIDTH, GRID_HEIGHT = 110, 90
GRID_WEST, GRID_SOUTH = 50, 470  # Tenths of a degree.
MERIDIONAL_RADIUS = 6_378_137
BOUNDS_PADDING = 0.0001  # 11 m latitude for the geographic lookup envelope.
ARCHIVE_HEADER_BYTES = 16 * 1024 * 1024
MAX_RASTER_BYTES = 5_000_000_000


def archive_rows(client, archive):
    response = client.get_object(Bucket=BUCKET, Key=archive.index_key)
    with closing(response["Body"]) as body:
        if not 1 <= response["ContentLength"] <= MAX_INDEX_BYTES:
            raise ReleaseError(f"Invalid TIFF index size for {archive.name}.")
        encoded = body.read(MAX_INDEX_BYTES + 1)
    if hashlib.sha256(encoded).hexdigest() != response.get("Metadata", {}).get("sha256"):
        raise ReleaseError(f"TIFF index checksum failed for {archive.name}.")
    rows = json.loads(encoded)
    if not isinstance(rows, list) or len(rows) != archive.tiff_count:
        raise ReleaseError(f"Unexpected TIFF count for {archive.name}.")
    names = set()
    end = 0
    for row in rows:
        if not isinstance(row, list) or len(row) != 3:
            raise ReleaseError(f"Invalid TIFF record in {archive.name}.")
        name, offset, size = row
        if (
            not isinstance(name, str) or not re.fullmatch(r"files/[^/]+\.tiff?", name, flags=re.IGNORECASE)
            or name in names or type(offset) is not int or type(size) is not int
            or not 1 <= size <= MAX_RASTER_BYTES or offset < end or offset % 512 or offset + size > archive.size
        ):
            raise ReleaseError(f"Invalid or duplicate TIFF in {archive.name}.")
        names.add(name)
        end = offset + size
    return rows


def pack_sheet(source_path, output_path, entry, name):
    resolution = entry["resolution"]
    allowed_crs = entry["epsg"]
    if isinstance(allowed_crs, int):
        allowed_crs = [allowed_crs]
    with rasterio.open(source_path) as raster:
        transform = raster.transform
        epsg = raster.crs.to_epsg() if raster.crs is not None else None
        width, height = raster.width, raster.height
        if (
            raster.driver != "GTiff" or raster.count != 1 or raster.dtypes[0] not in (
                "float32", "uint8", "int8", "uint16", "int16",
            )
            or epsg not in allowed_crs or epsg not in (25832, 25833)
            or raster.tags().get("AREA_OR_POINT", "Area") not in ("Point", "Area")
            or min(width, height) < 1 or max(width, height) > 65_535
            or not all(math.isfinite(value) for value in (transform.c, transform.f))
            or transform.b != 0 or transform.d != 0
            or not math.isclose(transform.a, resolution, rel_tol=0, abs_tol=1e-6)
            or not math.isclose(-transform.e, resolution, rel_tol=0, abs_tol=1e-6)
            or raster.scales != (1.0,) or raster.offsets != (0.0,)
        ):
            raise ReleaseError(
                f"Unexpected native grid for {entry['source']}/{name}: "
                f"EPSG:{epsg}, {width}×{height}, {tuple(transform)[:6]}, "
                f"{raster.dtypes}, scale {raster.scales}, offset {raster.offsets}."
            )
        pack_blocks(raster, Window(0, 0, width, height), output_path, horizontal_epsg=epsg)


def import_sheet(client, archive, entry, ordinal, row):
    name, offset, size = row
    key = f"{RASTER_PREFIX}{archive.name}/{ordinal}.g30"
    metadata = {"format": "g30d", "source-archive": archive.md5, "source-offset": str(offset), "source-size": str(size)}
    previous = read_remote(client.head_object, key)
    if previous is not None:
        if previous.get("Metadata") != metadata or not FIXED_HEADER.size <= previous["ContentLength"] <= MAX_RASTER_BYTES:
            raise ReleaseError(f"An incompatible object already exists at {key}.")
        return False

    with TemporaryDirectory(prefix="elevation-de-") as directory:
        source_path = Path(directory) / "sheet.tif"
        output_path = Path(directory) / "sheet.g30"
        download_archive_member(client, archive, name, offset, size, source_path)
        pack_sheet(source_path, output_path, entry, name)
        with output_path.open("rb") as content:
            digest = hashlib.file_digest(content, "md5").digest()
            content.seek(0)
            put_immutable(client, key, content, output_path.stat().st_size, digest, "application/octet-stream", metadata)
    return True


def import_shard(client, entries, shard, shards):
    with ThreadPoolExecutor(max_workers=8) as executor:
        for entry in entries.values():
            archive = germany_archive(entry)
            rows = archive_rows(client, archive)
            job = [(ordinal, rows[ordinal]) for ordinal in range(shard, len(rows), shards)]
            if not job:
                continue
            uploaded = 0
            for index in range(0, len(job), 64):
                group = job[index:index + 64]
                uploaded += sum(executor.map(lambda work: import_sheet(client, archive, entry, *work), group))
                print(f"{archive.name} {shard + 1}/{shards}: {index + len(group)}/{len(job)} TIFFs verified, {uploaded} uploaded.")


def archive_bounds(client, archive):
    length = min(ARCHIVE_HEADER_BYTES, archive.size)
    response = client.get_object(Bucket=BUCKET, Key=archive.key, Range=f"bytes=0-{length - 1}")
    with closing(response["Body"]) as body:
        if response.get("ContentRange") != f"bytes 0-{length - 1}/{archive.size}":
            raise ReleaseError(f"Unexpected TAR header response for {archive.name}.")
        prefix = body.read(length)
    with tarfile.open(fileobj=BytesIO(prefix), mode="r:") as source:
        for member in source:
            if member.name == "bounds.csv" and member.isreg():
                if member.offset_data + member.size <= len(prefix):
                    return source.extractfile(member).read()
                response = client.get_object(
                    Bucket=BUCKET, Key=archive.key, Range=f"bytes={member.offset_data}-{member.offset_data + member.size - 1}",
                )
                with closing(response["Body"]) as body:
                    return body.read(member.size)
            if member.name.startswith("files/"):
                break
    raise ReleaseError(f"Missing bounds.csv in the original {archive.name} archive.")


def geographic_bounds(row):
    left, bottom, right, top = (float(row[field]) for field in ("left", "bottom", "right", "top"))
    if not all(math.isfinite(value) for value in (left, bottom, right, top)) or not left < right or not bottom < top:
        raise ReleaseError("Invalid source raster bounds.")
    west, east = [math.degrees(x / MERIDIONAL_RADIUS) for x in (left, right)]
    south, north = [math.degrees(math.atan(math.sinh(y / MERIDIONAL_RADIUS))) for y in (bottom, top)]
    return [round(v, 8) for v in (west - BOUNDS_PADDING, south - BOUNDS_PADDING, east + BOUNDS_PADDING, north + BOUNDS_PADDING)]


def geographic_index(client, entries):
    bins = defaultdict(list)
    for entry in entries.values():
        archive = germany_archive(entry)
        rows = archive_rows(client, archive)
        ordinals = {row[0].removeprefix("files/"): ordinal for ordinal, row in enumerate(rows)}
        bounds = csv.DictReader(StringIO(archive_bounds(client, archive).decode("utf-8-sig"), newline=""))
        for row in bounds:
            filename = row["filename"]
            if filename not in ordinals:
                raise ReleaseError(f"Unknown or repeated bounds record for {archive.name}/{filename}.")
            ordinal = ordinals.pop(filename)
            west, south, east, north = geographic_bounds(row)
            width, height = int(row["width"]), int(row["height"])
            if not 1 <= width <= 65535 or not 1 <= height <= 65535:
                raise ReleaseError(f"Invalid source dimensions for {archive.name}/{filename}.")
            first_x, last_x = math.floor(west * 10) - GRID_WEST, math.floor(east * 10) - GRID_WEST
            first_y, last_y = math.floor(south * 10) - GRID_SOUTH, math.floor(north * 10) - GRID_SOUTH
            if not 0 <= first_x <= last_x < GRID_WIDTH or not 0 <= first_y <= last_y < GRID_HEIGHT:
                raise ReleaseError(f"Out-of-range German raster bounds for {archive.name}/{filename}.")
            record = [archive.name, ordinal, west, south, east, north, width, height]
            for y in range(first_y, last_y + 1):
                for x in range(first_x, last_x + 1):
                    bins[x, y].append(record)
        if ordinals:
            raise ReleaseError(f"Missing bounds records for {len(ordinals)} {archive.name} TIFFs.")
    return bins


def publish_indices(client, bins):
    def upload(item):
        (x, y), records = item
        key = f"{INDEX_PREFIX}{y}/{x}.json"
        data = (json.dumps({"rasters": records}, separators=(",", ":"), ensure_ascii=True) + "\n").encode("ascii")
        if len(data) > MANIFEST_MAX_BYTES:
            raise ReleaseError(f"German search index exceeds the range limit at {key}.")
        put_immutable(client, key, data, len(data), hashlib.md5(data).digest(), "application/json")
    with ThreadPoolExecutor(max_workers=8) as executor:
        for _ in executor.map(upload, bins.items()):
            pass


def verify_inventory(client, entries, bins):
    sizes = {source: bytearray(entry["tiffCount"]) for source, entry in entries.items()}
    raster_bytes = 0
    raster_count = 0
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=RASTER_PREFIX):
        for entry in page.get("Contents", []):
            key, size = entry["Key"], entry["Size"]
            match = re.fullmatch(r"([^/]+)/(0|[1-9]\d*)\.g30", key.removeprefix(RASTER_PREFIX))
            if not match or match[1] not in sizes or not FIXED_HEADER.size <= size <= MAX_RASTER_BYTES:
                raise ReleaseError(f"Unexpected German raster at {key}.")
            marks, ordinal = sizes[match[1]], int(match[2])
            if not 0 <= ordinal < len(marks) or marks[ordinal]:
                raise ReleaseError(f"Unexpected or duplicate German raster at {key}.")
            marks[ordinal] = 1
            raster_count += 1
            raster_bytes += size
    for source, marks in sizes.items():
        missing = marks.count(0)
        if missing:
            raise ReleaseError(f"R2 is missing {missing} {source} raster objects, begin with {marks.index(0)}.")

    expected = {f"{INDEX_PREFIX}{y}/{x}.json" for x, y in bins}
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=INDEX_PREFIX):
        for entry in page.get("Contents", []):
            if entry["Key"] not in expected or not 1 <= entry["Size"] <= MANIFEST_MAX_BYTES:
                raise ReleaseError(f"Unexpected German search index at {entry['Key']}.")
            expected.remove(entry["Key"])
    if expected:
        raise ReleaseError(f"R2 is missing {len(expected)} German search index objects.")
    return raster_count, raster_bytes


def make_manifest(entries, bins, raster_count, raster_bytes):
    coverage = bytearray((GRID_WIDTH * GRID_HEIGHT + 7) // 8)
    for x, y in bins:
        index = y * GRID_WIDTH + x
        coverage[index // 8] |= 1 << (index % 8)
    layers = []
    for entry in entries.values():
        layers.append({
            "id": entry["source"], "resolution": entry["resolution"], "verticalDatum": entry["verticalDatum"],
            "producer": entry["producer"], "attribution": entry["attribution"],
            "sourceArchiveMd5": entry["md5"],
        })
    return {
        "schema": 1, "dataset": "de-dgm", "release": RELEASE, "scope": "national",
        "layers": layers, "coverage": base64.b64encode(coverage).decode("ascii"),
        "tileCount": raster_count, "packedBytes": raster_bytes, "indexCount": len(bins),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    import_parser = commands.add_parser("import", help="Download, pack and upload a shard")
    import_parser.add_argument("--shard", type=int, required=True)
    import_parser.add_argument("--shards", type=int, required=True)
    commands.add_parser("publish", help="Verify and publish the search index and manifest")
    commands.add_parser("verify", help="Verify the complete German R2 release")
    arguments = parser.parse_args()
    if arguments.command == "import" and not 0 <= arguments.shard < arguments.shards <= 256:
        parser.error("Use 1 to 256 shards and a zero-based shard number.")

    try:
        entries = germany_sources()
        client = r2_client(Session())
        if arguments.command == "import":
            import_shard(client, entries, arguments.shard, arguments.shards)
        else:
            bins = geographic_index(client, entries)
            if arguments.command == "publish":
                publish_indices(client, bins)
            raster_count, raster_bytes = verify_inventory(client, entries, bins)
            manifest = make_manifest(entries, bins, raster_count, raster_bytes)
            if arguments.command == "publish":
                publish_manifest(client, manifest)
            verify_manifest(client, manifest)
    except (ReleaseError, TransferError) as error:
        parser.exit(1, f"{error}\n")
    except ClientError as error:
        status = error.response["ResponseMetadata"]["HTTPStatusCode"]
        parser.exit(1, f"{error.operation_name} returned HTTP {status}.\n")
    except (BotoCoreError, OSError, ValueError, tarfile.TarError) as error:
        parser.exit(1, f"{arguments.command} failed with {type(error).__name__}.\n")


if __name__ == "__main__":
    main()
