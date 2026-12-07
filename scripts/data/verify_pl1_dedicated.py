"""Verify the first 16 immutable PL1 canonical receipts before ending the dedicated lane."""

import os
import sys

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session

from import_regional import read_json, receipt_key
from packed_raster import r2_client
from prepare_sicily_poland import report_error
from r2_release import ReleaseError
from regional_sources import load_regional_sources, raster_release, shard_count
from stage_regional_shard import ImportPlan, check_parent_receipt


def verify_receipts(client, entry):
    release = "mh-pl1-8f88a50dad16"
    if entry["source"] != "pl1" or raster_release(entry) != release or shard_count(entry) != 28 or entry["tiffCount"] != 53_330:
        raise ReleaseError("The PL1 pin does not match the assigned sixteen canonical receipts.")
    plan = ImportPlan("pl1", "pl1", shard=0, shards=28, tiff_count=53_330, parts="a")
    missing = []
    for shard in range(16):
        key = receipt_key(entry, shard, plan.shards)
        receipt = read_json(client, key)
        if receipt is None:
            missing.append(shard)
        else:
            check_parent_receipt(receipt, plan, shard, key)
    if missing:
        raise ReleaseError(f"Missing canonical PL1 receipts in the dedicated lane: {missing}.")
    print(f"Verified all sixteen assigned {release} shard receipts covering 30,480 TIFFs.", flush=True)


def main():
    if os.environ.get("WORKERS_CI") != "1" or os.environ.get("WORKERS_CI_BRANCH") != "codex/verify-r2-pl1-dedicated":
        sys.exit("Use the dedicated Workers Builds preview for PL1 assigned-shard verification.")
    try:
        verify_receipts(r2_client(Session()), load_regional_sources()["pl1"])
    except (ClientError, ReleaseError, ValueError, BotoCoreError, OSError) as error:
        report_error("pl1", error)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
