"""Verify only the two immutable PL5 canonical receipts in private R2."""

import os
import sys

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session

from packed_raster import r2_client
from prepare_sicily_poland import report_error
from r2_release import ReleaseError
from regional_sources import load_regional_sources, raster_release, shard_count
from stage_regional_shard import ImportPlan, shard_receipts


def verify_receipts(client, entry):
    release = "mh-pl5-8e96c171fee9"
    if entry["source"] != "pl5" or raster_release(entry) != release or shard_count(entry) != 2 or entry["tiffCount"] != 50_323:
        raise ReleaseError("The PL5 pin does not match the two expected canonical receipts.")
    plan = ImportPlan("pl5", "pl5", shard=0, shards=2, tiff_count=50_323, parts="a")
    receipts = shard_receipts(client, entry, plan)
    missing = [shard for shard, receipt in enumerate(receipts) if receipt is None]
    if missing:
        raise ReleaseError(f"Missing canonical PL5 receipt shard IDs: {missing}.")
    print(f"Verified both immutable {release} shard receipts, for 25,162 and 25,161 TIFFs.", flush=True)


def main():
    if os.environ.get("WORKERS_CI") != "1" or os.environ.get("WORKERS_CI_BRANCH") != "codex/verify-r2-pl5-receipts":
        sys.exit("Use the dedicated Workers Builds preview for PL5 receipt verification.")
    try:
        verify_receipts(r2_client(Session()), load_regional_sources()["pl5"])
    except (ClientError, ReleaseError, ValueError, BotoCoreError, OSError) as error:
        report_error("pl5", error)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
