"""Pack already-archived raster shards from their Workers Builds preview branch."""

import argparse
import os
import re
import sys

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session

from import_regional import import_shard, index_source, read_json, receipt_key
from packed_raster import r2_client, read_remote
from prepare_ostn15 import UK_SOURCES, publish_grid, verify_grid
from r2_release import ReleaseError
from regional_index import load_descriptors
from regional_sources import load_regional_sources, raster_release, selected_sources, shard_count
from transfer_glo30_archive import TransferError, regional_archive, verify_index, verify_metadata


STAGING_SHARDS = {"autas": 4, "es2b": 15, "ukengland": 20, "ukscotland": 18, "ukwales": 3}


def shard_numbers(source, branch):
    match = re.fullmatch(rf"codex/import-r2-{source}-(0|[1-9][0-9]?)(?:-(0|[1-9][0-9]?))?", branch)
    if match is None:
        return ()
    numbers = tuple(int(value) for value in match.groups() if value is not None)
    if tuple(sorted(set(numbers))) != numbers or numbers[-1] >= STAGING_SHARDS[source]:
        return ()
    return numbers


def verified_receipts(client, entry):
    archive = regional_archive(entry)
    shards = shard_count(entry)
    finished = []
    for number in range(shards):
        key = receipt_key(entry, number, shards)
        receipt = read_json(client, key)
        if receipt is None:
            continue
        if receipt.get("source") != archive.name or receipt.get("tiffCount") != len(range(number, archive.tiff_count, shards)):
            raise ReleaseError(f"Invalid {archive.name} shard receipt at {key}.")
        finished.append(number)
    return finished


def stage(client, entry, requested, *, require_complete=False):
    archive = regional_archive(entry)
    shards = shard_count(entry)
    if shards != STAGING_SHARDS.get(archive.name) or any(not 0 <= shard < shards for shard in requested):
        raise ReleaseError(f"The preview branch does not match the pinned {archive.name} import plan.")

    original = read_remote(client.head_object, archive.key)
    index = read_remote(client.head_object, archive.index_key)
    if original is None or not original.get("ETag") or index is None:
        raise ReleaseError(f"The verified {archive.name} archive or TIFF index is missing from R2.")
    verify_metadata(archive, original, original["ETag"])
    verify_index(client, archive, index, original["ETag"])

    needs_ostn15 = archive.name in UK_SOURCES
    if needs_ostn15:
        if archive.name == "ukwales" and 0 in requested:
            publish_grid(client)
        else:
            verify_grid(client)
    for shard in requested:
        import_shard(client, entry, shard, shards)
    finished = verified_receipts(client, entry)
    if not set(requested).issubset(finished):
        raise ReleaseError(f"The requested {archive.name} shards did not write all verified receipts.")
    print(f"Verified {archive.name} canonical shards in R2: {finished}.", flush=True)
    if len(finished) == shards:
        if needs_ostn15:
            verify_grid(client)
        index_source(client, entry)
        _, manifest = load_descriptors(client, {archive.name: entry})
        print(f"Validated {archive.name} source descriptor for {manifest['tileCount']:,} packed raster windows.", flush=True)
    elif require_complete:
        missing = sorted(set(range(shards)).difference(finished))
        raise ReleaseError(f"{archive.name} source indexing still requires canonical shards {missing}.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", choices=STAGING_SHARDS)
    parser.add_argument("--require-complete", action="store_true")
    args = parser.parse_args()
    requested = shard_numbers(args.source, os.environ.get("WORKERS_CI_BRANCH", ""))
    if os.environ.get("WORKERS_CI") != "1" or not requested:
        parser.error("This import requires a matching Workers Builds preview branch.")
    try:
        entries = load_regional_sources()
        (source,) = selected_sources(args.source, entries)
        client = r2_client(Session())
        stage(client, entries[source], requested, require_complete=args.require_complete)
        if source == "es2b" and requested == (10,):
            for other in ("ukengland", "ukscotland"):
                entry = entries[other]
                receipts = verified_receipts(client, entry)
                descriptor = read_json(client, f"{raster_release(entry)}/source.json")
                print(f"Verified {other} canonical shards in R2: {receipts}; source indexed: {descriptor is not None}.", flush=True)
    except (ReleaseError, TransferError) as error:
        sys.exit(str(error))
    except ClientError as error:
        status = error.response["ResponseMetadata"]["HTTPStatusCode"]
        sys.exit(f"R2 {error.operation_name} returned HTTP {status}.")
    except (BotoCoreError, OSError, ValueError) as error:
        sys.exit(f"Regional staging failed with {type(error).__name__}.")


if __name__ == "__main__":
    main()
