"""Pack the native Mapterhorn German terrain sheets and publish their R2 index."""

import argparse
import base64
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import csv
from io import StringIO
import hashlib
import json
import math
import re
import tarfile

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session

from packed_raster import FIXED_HEADER, publish_manifest, put_immutable, r2_client, verify_manifest
from projected_import import MAX_RASTER_BYTES, archive_bounds, archive_rows, geographic_bounds, import_sheet
from r2_release import MANIFEST_MAX_BYTES, ReleaseError
from transfer_glo30_archive import BUCKET, TransferError, germany_archive, germany_sources


RELEASE = "de-mapterhorn-v1"
RASTER_PREFIX = f"{RELEASE}/rasters/"
INDEX_PREFIX = f"{RELEASE}/index/"
GRID_WIDTH, GRID_HEIGHT = 110, 90
GRID_WEST, GRID_SOUTH = 50, 470  # Tenths of a degree.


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
                uploaded += sum(executor.map(lambda work: import_sheet(client, archive, entry, *work, RASTER_PREFIX), group))
                print(f"{archive.name} {shard + 1}/{shards}: {index + len(group)}/{len(job)} TIFFs verified, {uploaded} uploaded.")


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
