"""Resume a planned regional shard using only its staged private R2 archive."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import os
import re
from time import monotonic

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


GROUP_SIZE = 64


@dataclass(frozen=True)
class ImportPlan:
    source: str
    branch: str
    shard: int
    shards: int
    tiff_count: int
    parts: str


PLANS = {
    "chzh": ImportPlan("chzh", "chzh-2", shard=2, shards=4, tiff_count=7784, parts="ab"),
    "frrgealti5guiana": ImportPlan("frrgealti5guiana", "frrgealti5guiana", shard=0, shards=1, tiff_count=3543, parts="abcd"),
}


def verify_staged_archive(client, archive):
    head = client.head_object(Bucket=BUCKET, Key=archive.key)
    etag = head.get("ETag")
    if not isinstance(etag, str) or not re.fullmatch(r'"[a-f0-9]{32}(?:-\d+)?"', etag):
        raise ReleaseError(f"The staged {archive.name} archive has no valid R2 ETag.")
    verify_metadata(archive, head, etag)
    index_head = client.head_object(Bucket=BUCKET, Key=archive.index_key)
    rows = verify_index(client, archive, index_head, etag)
    if any(not re.fullmatch(r"files/[^/]+\.tiff?", name, flags=re.IGNORECASE) for name, _, _ in rows):
        raise ReleaseError(f"Unexpected {archive.name} TIFF member name in the verified index.")
    return rows, etag


def read_group(client, key, source, ordinals):
    group = read_json(client, key)
    if group is None:
        return None
    if (not isinstance(group, dict) or type(group.get("schema")) is not int or group["schema"] != 1
            or group.get("source") != source or group.get("ordinals") != list(ordinals)
            or not isinstance(group.get("projections"), dict) or not isinstance(group.get("rasters"), list)):
        raise ReleaseError(f"Invalid regional import checkpoint at {key}.")
    members = set()
    for item in group["rasters"]:
        if not isinstance(item, list) or len(item) != 2:
            raise ReleaseError(f"Invalid regional raster record at {key}.")
        record, size = item
        if (not isinstance(record, list) or len(record) not in (14, 15) or record[0] != source
                or type(record[1]) is not int or record[1] // MEMBER_STRIDE not in ordinals or record[1] in members
                or type(size) is not int or not FIXED_HEADER.size < size <= MAX_PACKED_BYTES):
            raise ReleaseError(f"Invalid regional raster record at {key}.")
        members.add(record[1])
    return group


def check_parent_receipt(receipt, plan, shard, key):
    expected = len(range(shard, plan.tiff_count, plan.shards))
    if (not isinstance(receipt, dict) or receipt.get("source") != plan.source or receipt.get("tiffCount") != expected
            or not isinstance(receipt.get("projections"), dict) or not isinstance(receipt.get("rasters"), list)):
        raise ReleaseError(f"Invalid canonical regional shard receipt at {key}.")


def shard_receipts(client, entry, plan):
    receipts = []
    for shard in range(plan.shards):
        key = receipt_key(entry, shard, plan.shards)
        receipt = read_json(client, key)
        if receipt is not None:
            check_parent_receipt(receipt, plan, shard, key)
        receipts.append(receipt)
    return receipts


def stage_part(client, entry, plan, part, *, max_new_groups=None, deadline=None, workers=4):
    archive = regional_archive(entry)
    if (archive.name, archive.tiff_count, shard_count(entry)) != (plan.source, plan.tiff_count, plan.shards):
        raise ReleaseError(f"The {plan.source} source pin no longer matches this import plan.")
    rows, etag = verify_staged_archive(client, archive)
    job = range(plan.shard, len(rows), plan.shards)
    groups = [job[start:start + GROUP_SIZE] for start in range(0, len(job), GROUP_SIZE)]
    groups_per_part = (len(groups) + len(plan.parts) - 1) // len(plan.parts)
    start = plan.parts.index(part) * groups_per_part
    stop = min(start + groups_per_part, len(groups))
    if start >= stop:
        raise ReleaseError(f"Empty import part {part} for {plan.source}.")
    target_key = receipt_key(entry, plan.shard, plan.shards)
    parents = shard_receipts(client, entry, plan)
    if parents[plan.shard] is not None:
        print(f"Verified completed {plan.source} shard {plan.shard + 1}/{plan.shards}.", flush=True)
        if all(receipt is not None for receipt in parents):
            index_source(client, entry)
        return

    prefix = checkpoint_prefix(entry, plan)
    new_groups = 0
    with rasterio.Env(GDAL_CACHEMAX=256 * 1024 * 1024), ThreadPoolExecutor(max_workers=workers) as executor:
        for number in range(start, stop):
            ordinals = groups[number]
            key = f"{prefix}/{number}.json"
            if read_group(client, key, plan.source, ordinals) is None:
                if ((max_new_groups is not None and new_groups >= max_new_groups)
                        or (deadline is not None and monotonic() >= deadline)):
                    print(f"{plan.source} paused at group {number + 1}/{len(groups)} after {new_groups} new checkpoints.", flush=True)
                    return
                projections, rasters = {}, []
                for definitions, windows in executor.map(
                    lambda ordinal: import_tiff(client, archive, entry, ordinal, rows[ordinal], archive_etag=etag),
                    ordinals,
                ):
                    add_projections(projections, definitions)
                    rasters.extend(windows)
                publish_json(client, key, {
                    "schema": 1, "source": plan.source, "ordinals": list(ordinals),
                    "projections": projections, "rasters": rasters,
                })
                new_groups += 1
            print(f"Verified {plan.source} group {number + 1}/{len(groups)} ({len(ordinals)} TIFFs).", flush=True)

    if publish_shard_receipt(client, entry, plan, groups):
        if all(receipt is not None for receipt in shard_receipts(client, entry, plan)):
            index_source(client, entry)
    else:
        print(f"{plan.source} part {part} complete. Waiting for the remaining checkpoints.", flush=True)


def checkpoint_prefix(entry, plan):
    return f"{raster_release(entry)}/shards/checkpoints-v1/{plan.shard}-of-{plan.shards}"


def publish_shard_receipt(client, entry, plan, groups):
    prefix = checkpoint_prefix(entry, plan)
    target_key = receipt_key(entry, plan.shard, plan.shards)
    tiff_count = len(range(plan.shard, plan.tiff_count, plan.shards))
    projections, rasters = {}, []
    for number, ordinals in enumerate(groups):
        group = read_group(client, f"{prefix}/{number}.json", plan.source, ordinals)
        if group is None:
            return False
        add_projections(projections, group["projections"])
        rasters.extend(group["rasters"])
    # Concurrent finalizers assemble identical bytes in the original shard order.
    publish_json(client, target_key, {
        "source": plan.source, "tiffCount": tiff_count, "projections": projections, "rasters": rasters,
    })
    check_parent_receipt(read_json(client, target_key), plan, plan.shard, target_key)
    print(f"Verified complete {plan.source} shard {plan.shard + 1}/{plan.shards} ({tiff_count} TIFFs).", flush=True)
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", choices=PLANS, required=True)
    parser.add_argument("--part", choices=("a", "b", "c", "d"), required=True)
    args = parser.parse_args()
    plan = PLANS[args.source]
    branch = f"codex/import-r2-{plan.branch}-{args.part}"
    if args.part not in plan.parts or os.environ.get("WORKERS_CI") != "1" or os.environ.get("WORKERS_CI_BRANCH") != branch:
        parser.error("Use the authorized Workers Builds preview branch for this regional staging part.")
    try:
        stage_part(r2_client(Session()), load_regional_sources()[plan.source], plan, args.part)
    except (ReleaseError, TransferError, ValueError) as error:
        parser.exit(1, f"{error}\n")
    except ClientError as error:
        status = error.response["ResponseMetadata"]["HTTPStatusCode"]
        parser.exit(1, f"R2 {error.operation_name} returned HTTP {status}.\n")
    except (BotoCoreError, OSError) as error:
        parser.exit(1, f"Regional staging failed with {type(error).__name__}.\n")


if __name__ == "__main__":
    main()
