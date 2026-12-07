"""Resume both PL5 shards in one bounded Workers Builds preview from verified R2."""

from dataclasses import replace
from itertools import chain
import os
import sys
from time import monotonic

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session
import rasterio

from coalesce_pl5_ranges import pack_pl5_ranges, plan_ranges
from import_regional import add_projections, index_source, publish_json
from packed_raster import r2_client
from prepare_sicily_poland import report_error
from r2_release import ReleaseError
from regional_sources import load_regional_sources, raster_release, shard_count
from stage_regional_shard import (
    GROUP_SIZE, ImportPlan, checkpoint_prefix, publish_shard_receipt, shard_receipts, verify_staged_archive,
)
from transfer_glo30_archive import BUCKET, TransferError, regional_archive


SOURCE = "pl5"
BRANCH = "codex/import-r2-pl5-coalesced"
PLAN = ImportPlan(SOURCE, SOURCE, shard=0, shards=2, tiff_count=50_323, parts="a")
MAX_NEW_GROUPS = 64


def group_ordinals(shard, count):
    job = range(shard, count, PLAN.shards)
    return [job[start:start + GROUP_SIZE] for start in range(0, len(job), GROUP_SIZE)]


def stage_pl5(client, entry, deadline, *, max_new_groups=MAX_NEW_GROUPS):
    archive = regional_archive(entry)
    if (archive.name, archive.tiff_count, shard_count(entry)) != (SOURCE, PLAN.tiff_count, PLAN.shards):
        raise ReleaseError("The staged PL5 source does not match the authorized import plan.")
    rows, etag = verify_staged_archive(client, archive)
    plans = [replace(PLAN, shard=shard) for shard in range(PLAN.shards)]
    parents = shard_receipts(client, entry, PLAN)
    missing = [shard for shard, receipt in enumerate(parents) if receipt is None]
    print(f"PL5 canonical shards absent at start: {missing}.", flush=True)
    groups = {shard: group_ordinals(shard, len(rows)) for shard in missing}
    keys = {shard: [f"{checkpoint_prefix(entry, plans[shard])}/{number}.json" for number in range(len(groups[shard]))]
            for shard in missing}
    present = set()
    for shard_keys in keys.values():
        prefix = shard_keys[0].rsplit("/", 1)[0] + "/"
        for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=prefix):
            present.update(item["Key"] for item in page.get("Contents", []))
    packed_keys = set()
    if missing:
        prefix = f"{raster_release(entry)}/rasters/{SOURCE}/"
        for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=prefix):
            packed_keys.update(item["Key"] for item in page.get("Contents", []))
    completed_groups = requested_tiles = requested_ranges = requested_bytes = useful_bytes = 0
    start_time = monotonic()
    with rasterio.Env(GDAL_CACHEMAX=256 * 1024 * 1024):
        for number in range(max((len(job) for job in groups.values()), default=0)):
            pending = {}
            for shard, job in groups.items():
                if number >= len(job):
                    continue
                key = keys[shard][number]
                if key not in present:
                    pending[shard] = (key, job[number])
            if not pending:
                continue
            if completed_groups >= max_new_groups or monotonic() >= deadline:
                break
            ordinals = sorted(chain.from_iterable(job for _, job in pending.values()))
            outputs = {shard: ({}, []) for shard in pending}
            for ordinal, definitions, rasters in pack_pl5_ranges(client, archive, entry, rows, etag, ordinals, workers=4, packed_keys=packed_keys):
                projections, packed_rasters = outputs[ordinal % PLAN.shards]
                add_projections(projections, definitions)
                packed_rasters.extend(rasters)
            for shard, (key, assigned) in pending.items():
                projections, rasters = outputs[shard]
                publish_json(client, key, {
                    "schema": 1, "source": SOURCE, "ordinals": list(assigned),
                    "projections": projections, "rasters": rasters,
                })
                present.add(key)
            completed_groups += 1
            requested_tiles += len(ordinals)
            useful_bytes += sum(rows[ordinal][2] for ordinal in ordinals)
            for start, end, _ in plan_ranges(rows, ordinals):
                requested_ranges += 1
                requested_bytes += end - start
            print(f"Verified PL5 checkpoint group {number + 1}; {len(ordinals)} new TIFFs.", flush=True)

    for shard, job in groups.items():
        # Listing schedules work only. The canonical assembler still reads and
        # validates every immutable checkpoint before the shard can be published.
        if all(key in present for key in keys[shard]):
            publish_shard_receipt(client, entry, plans[shard], job)
    remaining = [shard for shard, receipt in enumerate(shard_receipts(client, entry, PLAN)) if receipt is None]
    print(
        f"PL5 slice: {requested_tiles} TIFFs, {requested_ranges} planned R2 ranges, "
        f"{requested_bytes} requested bytes for {useful_bytes} TIFF bytes in {monotonic() - start_time:.1f} s. "
        f"Canonical shards still absent: {remaining}.", flush=True,
    )
    if not remaining:
        index_source(client, entry)


def main():
    if os.environ.get("WORKERS_CI") != "1" or os.environ.get("WORKERS_CI_BRANCH") != BRANCH:
        sys.exit("Use the authorized Workers Builds preview branch for this PL5 staging job.")
    try:
        deadline = monotonic() + 11 * 60
        stage_pl5(r2_client(Session()), load_regional_sources()[SOURCE], deadline)
    except (ClientError, ReleaseError, TransferError, ValueError, BotoCoreError, OSError) as error:
        report_error(SOURCE, error)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
