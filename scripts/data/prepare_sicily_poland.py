"""Verify staged Sicily and Poland inventories, then resume one Sicily shard in R2."""

from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
import json
import os
import sys
from time import monotonic

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session

from import_regional import index_source, read_json
from packed_raster import r2_client
from r2_release import ReleaseError
from regional_sources import load_regional_sources, raster_release, shard_count
from stage_regional_shard import ImportPlan, shard_receipts, stage_part, verify_staged_archive
from transfer_glo30_archive import TransferError, regional_archive


BRANCH = "codex/import-r2-itsicily-next"
SOURCES = ("itsicily", "pl5", "pl1")


def inspect_source(client, entry):
    archive = regional_archive(entry)
    rows, _ = verify_staged_archive(client, archive)
    plan = ImportPlan(archive.name, archive.name, shard=0, shards=shard_count(entry), tiff_count=archive.tiff_count, parts="a")
    receipts = shard_receipts(client, entry, plan)
    missing = [shard for shard, receipt in enumerate(receipts) if receipt is None]
    descriptor = read_json(client, f"{raster_release(entry)}/source.json")
    if descriptor is not None:
        layer = descriptor.get("layer") if isinstance(descriptor, dict) else None
        if not isinstance(layer, dict) or layer.get("id") != plan.source or missing:
            raise ReleaseError(f"The {plan.source} descriptor disagrees with its canonical receipts.")
    input_bytes = [0] * plan.shards
    for ordinal, (_, _, size) in enumerate(rows):
        input_bytes[ordinal % plan.shards] += size
    print("R2 regional inventory " + json.dumps({
        "source": plan.source, "tiffs": plan.tiff_count, "canonicalShards": plan.shards,
        "missingShards": missing, "descriptor": descriptor is not None,
        "maxTiffBytes": max(row[2] for row in rows), "shardInputBytes": input_bytes,
    }, separators=(",", ":")), flush=True)
    return plan, missing


def report_error(source, error):
    if isinstance(error, ClientError):
        status = error.response["ResponseMetadata"]["HTTPStatusCode"]
        print(f"R2 {source}: {error.operation_name} returned HTTP {status}.", file=sys.stderr, flush=True)
    elif isinstance(error, (BotoCoreError, OSError)):
        print(f"R2 {source}: {type(error).__name__}.", file=sys.stderr, flush=True)
    else:
        print(f"R2 {source}: {error}", file=sys.stderr, flush=True)


def prepare(client, entries, deadline):
    inventories = {}
    with ThreadPoolExecutor(max_workers=3) as executor:
        checks = {source: executor.submit(inspect_source, client, entries[source]) for source in SOURCES}
        for source, check in checks.items():
            try:
                inventories[source] = check.result()
            except (ClientError, ReleaseError, TransferError, ValueError, BotoCoreError, OSError) as error:
                report_error(source, error)
    if "itsicily" not in inventories:
        raise ReleaseError("The Sicily archive and receipt preflight did not pass.")
    plan, missing = inventories["itsicily"]
    if missing:
        plan = replace(plan, shard=missing[0])
        print(f"Staging {plan.source} canonical shard {plan.shard}/{plan.shards} (zero-based).", flush=True)
        stage_part(client, entries["itsicily"], plan, "a", max_new_groups=32, deadline=deadline, workers=8)
    else:
        index_source(client, entries["itsicily"])
    unchecked = [source for source in SOURCES if source not in inventories]
    if unchecked:
        raise ReleaseError(f"R2 inventory verification failed for {', '.join(unchecked)}.")


def main():
    if os.environ.get("WORKERS_CI") != "1" or os.environ.get("WORKERS_CI_BRANCH") != BRANCH:
        sys.exit("Use the authorized Workers Builds preview branch for this regional staging job.")
    try:
        deadline = monotonic() + 11 * 60
        prepare(r2_client(Session()), load_regional_sources(), deadline)
    except (ClientError, ReleaseError, TransferError, ValueError, BotoCoreError, OSError) as error:
        report_error("itsicily", error)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
