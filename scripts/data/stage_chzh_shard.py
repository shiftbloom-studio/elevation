"""Resume the two halves of the Zürich import from an existing, verified R2 archive."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import os
import re

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session
import rasterio

from import_regional import (
    MAX_PACKED_BYTES, MEMBER_STRIDE, add_projections, import_tiff, index_source, publish_json, read_json, receipt_key,
)
from packed_raster import FIXED_HEADER, r2_client
from r2_release import ReleaseError
from regional_sources import load_regional_sources, raster_release, shard_count
from transfer_glo30_archive import BUCKET, TransferError, regional_archive, verify_index, verify_metadata


SOURCE = "chzh"
SHARD = 2
SHARDS = 4
TIFF_COUNT = 7784
GROUP_SIZE = 64
PARTS = {"a": range(16), "b": range(16, 31)}


def verify_staged_archive(client, archive):
    head = client.head_object(Bucket=BUCKET, Key=archive.key)
    etag = head.get("ETag")
    if not isinstance(etag, str) or not re.fullmatch(r'"[a-f0-9]{32}(?:-\d+)?"', etag):
        raise ReleaseError("The staged Zürich archive has no valid R2 ETag.")
    verify_metadata(archive, head, etag)
    index_head = client.head_object(Bucket=BUCKET, Key=archive.index_key)
    rows = verify_index(client, archive, index_head, etag)
    if any(not re.fullmatch(r"files/[^/]+\.tiff?", name, flags=re.IGNORECASE) for name, _, _ in rows):
        raise ReleaseError("Unexpected Zürich TIFF member name in the verified index.")
    return rows, etag


def read_group(client, key, ordinals):
    group = read_json(client, key)
    if group is None:
        return None
    if (not isinstance(group, dict) or type(group.get("schema")) is not int or group["schema"] != 1
            or group.get("source") != SOURCE or group.get("ordinals") != list(ordinals)
            or not isinstance(group.get("projections"), dict) or not isinstance(group.get("rasters"), list)):
        raise ReleaseError(f"Invalid Zürich import checkpoint at {key}.")
    members = set()
    for item in group["rasters"]:
        if not isinstance(item, list) or len(item) != 2:
            raise ReleaseError(f"Invalid Zürich raster record at {key}.")
        record, size = item
        if (not isinstance(record, list) or len(record) != 14 or record[0] != SOURCE
                or type(record[1]) is not int or record[1] // MEMBER_STRIDE not in ordinals or record[1] in members
                or type(size) is not int or not FIXED_HEADER.size < size <= MAX_PACKED_BYTES):
            raise ReleaseError(f"Invalid Zürich raster record at {key}.")
        members.add(record[1])
    return group


def check_parent_receipt(receipt, shard, key):
    expected = len(range(shard, TIFF_COUNT, SHARDS))
    if (not isinstance(receipt, dict) or receipt.get("source") != SOURCE or receipt.get("tiffCount") != expected
            or not isinstance(receipt.get("projections"), dict) or not isinstance(receipt.get("rasters"), list)):
        raise ReleaseError(f"Invalid canonical Zürich shard receipt at {key}.")


def stage_part(client, entry, part):
    archive = regional_archive(entry)
    if (archive.name, archive.tiff_count, shard_count(entry)) != (SOURCE, TIFF_COUNT, SHARDS):
        raise ReleaseError("The Zürich source pin no longer matches this import plan.")
    rows, etag = verify_staged_archive(client, archive)
    job = range(SHARD, len(rows), SHARDS)
    groups = [job[start:start + GROUP_SIZE] for start in range(0, len(job), GROUP_SIZE)]
    target_key = receipt_key(entry, SHARD, SHARDS)
    parents = {}
    for shard in range(SHARDS):
        key = receipt_key(entry, shard, SHARDS)
        parents[shard] = read_json(client, key)
        if parents[shard] is not None:
            check_parent_receipt(parents[shard], shard, key)
    if any(parents[shard] is None for shard in range(SHARDS) if shard != SHARD):
        raise ReleaseError("The Zurich import plan requires the other three canonical shard receipts.")
    if parents[SHARD] is not None:
        print(f"Verified completed {SOURCE} shard {SHARD + 1}/{SHARDS}.", flush=True)
        index_source(client, entry)
        return

    prefix = f"{raster_release(entry)}/shards/checkpoints-v1/{SHARD}-of-{SHARDS}"
    with rasterio.Env(GDAL_CACHEMAX=256 * 1024 * 1024), ThreadPoolExecutor(max_workers=4) as executor:
        for number in PARTS[part]:
            ordinals = groups[number]
            key = f"{prefix}/{number}.json"
            if read_group(client, key, ordinals) is None:
                projections, rasters = {}, []
                for definitions, windows in executor.map(
                    lambda ordinal: import_tiff(client, archive, entry, ordinal, rows[ordinal], archive_etag=etag),
                    ordinals,
                ):
                    add_projections(projections, definitions)
                    rasters.extend(windows)
                publish_json(client, key, {
                    "schema": 1, "source": SOURCE, "ordinals": list(ordinals),
                    "projections": projections, "rasters": rasters,
                })
            print(f"Verified Zürich group {number + 1}/{len(groups)} ({len(ordinals)} TIFFs).", flush=True)

    projections, rasters = {}, []
    for number, ordinals in enumerate(groups):
        group = read_group(client, f"{prefix}/{number}.json", ordinals)
        if group is None:
            print(f"Zürich part {part} complete; the other part is still pending.", flush=True)
            return
        add_projections(projections, group["projections"])
        rasters.extend(group["rasters"])
    # Concurrent finalizers assemble identical bytes in the original shard order.
    publish_json(client, target_key, {
        "source": SOURCE, "tiffCount": len(job), "projections": projections, "rasters": rasters,
    })
    check_parent_receipt(read_json(client, target_key), SHARD, target_key)
    print(f"Verified complete Zürich shard {SHARD + 1}/{SHARDS} ({len(job)} TIFFs).", flush=True)
    index_source(client, entry)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--part", choices=PARTS, required=True)
    args = parser.parse_args()
    if os.environ.get("WORKERS_CI") != "1" or os.environ.get("WORKERS_CI_BRANCH") != f"codex/import-r2-chzh-2-{args.part}":
        parser.error("Use the authorized Workers Builds preview branch for this Zürich staging part.")
    try:
        stage_part(r2_client(Session()), load_regional_sources()[SOURCE], args.part)
    except (ReleaseError, TransferError, ValueError) as error:
        parser.exit(1, f"{error}\n")
    except ClientError as error:
        status = error.response["ResponseMetadata"]["HTTPStatusCode"]
        parser.exit(1, f"R2 {error.operation_name} returned HTTP {status}.\n")
    except (BotoCoreError, OSError) as error:
        parser.exit(1, f"Zürich staging failed with {type(error).__name__}.\n")


if __name__ == "__main__":
    main()
