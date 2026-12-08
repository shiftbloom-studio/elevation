"""Pack a bounded set of native TIFFs from a verified private R2 archive."""

from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
from itertools import chain, islice
import json
from pathlib import Path
import re
import shutil
import sys
from tempfile import gettempdir

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session
import rasterio

from import_regional import (
    MAX_PACKED_BYTES, MEMBER_STRIDE, add_projections, import_shard, import_tiff, index_source, publish_json, read_json, receipt_key,
)
from packed_raster import FIXED_HEADER, r2_client
from prepare_ostn15 import UK_SOURCES, verify_grid
from r2_release import ReleaseError
from regional_sources import load_regional_sources, raster_release, selected_sources, shard_count
from stage_regional_index import assemble_index
from transfer_glo30_archive import BUCKET, TransferError, regional_archive, verify_index, verify_metadata


def group_width(entry):
    return min(64, max(1, 320_000_000 * entry["tiffCount"] // entry["size"]))


def verified_archive(client, entry):
    archive = regional_archive(entry)
    head = client.head_object(Bucket=BUCKET, Key=archive.key)
    etag = head.get("ETag")
    if not isinstance(etag, str) or not re.fullmatch(r'"[a-f0-9]{32}(?:-\d+)?"', etag):
        raise ReleaseError(f"Missing archive ETag for {archive.name}.")
    verify_metadata(archive, head, etag)
    rows = verify_index(client, archive, client.head_object(Bucket=BUCKET, Key=archive.index_key), etag)
    if any(not re.fullmatch(r"files/[^/]+\.tiff?", name, flags=re.IGNORECASE) for name, _, _ in rows):
        raise ReleaseError(f"Unexpected TIFF member name for {archive.name}.")
    return archive, etag, rows


def valid_records(receipt, source, ordinals, key):
    if (not isinstance(receipt.get("projections"), dict) or not isinstance(receipt.get("rasters"), list)):
        raise ReleaseError(f"Invalid raster receipt at {key}.")
    members = set()
    for item in receipt["rasters"]:
        if not isinstance(item, list) or len(item) != 2:
            raise ReleaseError(f"Invalid packed TIFF record at {key}.")
        record, size = item
        if (not isinstance(record, list) or len(record) not in (14, 15) or record[0] != source
                or type(record[1]) is not int or record[1] // MEMBER_STRIDE not in ordinals
                or record[1] in members or type(size) is not int or not FIXED_HEADER.size < size <= MAX_PACKED_BYTES):
            raise ReleaseError(f"Invalid packed TIFF record at {key}.")
        members.add(record[1])


def checked_receipt(client, key, source, ordinals, etag=None):
    receipt = read_json(client, key)
    if receipt is None:
        return None
    if (not isinstance(receipt, dict) or receipt.get("source") != source
            or receipt.get("tiffCount") != len(ordinals)
            or (etag is not None and (receipt.get("ordinals") != list(ordinals) or receipt.get("archiveEtag") != etag))):
        raise ReleaseError(f"Invalid shard receipt at {key}.")
    valid_records(receipt, source, ordinals, key)
    return receipt


def finish_shard(client, source, etag, ordinals, groups, keys, target):
    if keys:
        prefix = keys[0].rsplit("/", 1)[0] + "/"
        present = {
            item["Key"]
            for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=prefix)
            for item in page.get("Contents", [])
        }
        if not set(keys).issubset(present):
            return
    projections, rasters = {}, []
    for key, group in zip(keys, groups, strict=True):
        checkpoint = checked_receipt(client, key, source, group, etag)
        if checkpoint is None:
            raise ReleaseError(f"Missing checkpoint at {key}.")
        add_projections(projections, checkpoint["projections"])
        rasters.extend(checkpoint["rasters"])
    publish_json(client, target, {
        "source": source, "tiffCount": len(ordinals), "projections": projections, "rasters": rasters,
    })
    checked_receipt(client, target, source, ordinals)
    print(f"Verified completed canonical shard {target}.", flush=True)


def shard_groups(entry, shard):
    shards = shard_count(entry)
    ordinals = range(shard, entry["tiffCount"], shards)
    size = group_width(entry)
    groups = [ordinals[start:start + size] for start in range(0, len(ordinals), size)]
    prefix = f"{raster_release(entry)}/shards/bulk-v1/{shard}-of-{shards}"
    keys = [f"{prefix}/{number}.json" for number in range(len(groups))]
    return ordinals, groups, keys


def import_groups(client, entry, task):
    source = entry["source"]
    shards = shard_count(entry)
    shard = task["shard"]
    if type(shard) is not int or not 0 <= shard < shards:
        raise ReleaseError(f"Invalid canonical shard for {source}.")
    ordinals, groups, keys = shard_groups(entry, shard)
    first, stop = task["first"], task["stop"]
    if type(first) is not int or type(stop) is not int or not 0 <= first < stop <= len(groups):
        raise ReleaseError(f"Invalid checkpoint interval for {source} shard {shard}.")
    target = receipt_key(entry, shard, shards)
    if checked_receipt(client, target, source, ordinals) is not None:
        print(f"Reused verified canonical shard {target}.", flush=True)
        return
    if source in UK_SOURCES:
        verify_grid(client)
    archive, etag, rows = verified_archive(client, entry)
    largest = max(rows[ordinal][2] for ordinal in chain.from_iterable(groups[first:stop]))
    disk = shutil.disk_usage(gettempdir()).free
    if largest + MAX_PACKED_BYTES + 512 * 1024**2 > disk:
        raise ReleaseError(f"A {largest:,}-byte TIFF of {source} exceeds this build's available workspace.")
    overlap_usgs = source.startswith("us1") and group_width(entry) in (3, 4)
    worker_limit = 8 if largest < 32 * 1024**2 else 4
    if source == "nz":
        worker_limit = 2
    elif overlap_usgs:
        worker_limit = 4
    workers = min(worker_limit, (disk - 512 * 1024**2) // (largest + MAX_PACKED_BYTES))
    print(f"Processing {source} shard {shard + 1}/{shards}, groups {first + 1}–{stop}/{len(groups)}, "
          f"{workers} workers, largest TIFF {largest:,} bytes.", flush=True)

    def pack_tiff(ordinal):
        return import_tiff(client, archive, entry, ordinal, rows[ordinal], archive_etag=etag)

    def log_group(index):
        print(f"Verified {source} shard {shard + 1}/{shards} group {index + 1}/{len(groups)}.", flush=True)

    def reuse_group(index):
        if checked_receipt(client, keys[index], source, groups[index], etag) is None:
            return False
        log_group(index)
        return True

    def save_group(index, results):
        projections, rasters = {}, []
        for definitions, windows in results:
            add_projections(projections, definitions)
            rasters.extend(windows)
        group = groups[index]
        publish_json(client, keys[index], {
            "source": source, "tiffCount": len(group), "ordinals": list(group),
            "archiveEtag": etag, "projections": projections, "rasters": rasters,
        })
        log_group(index)

    def pack_group(index, map_tiffs):
        if not reuse_group(index):
            save_group(index, map_tiffs(pack_tiff, groups[index]))

    def pack_usgs_groups(executor, indexes):
        # Bound both the number of open receipt groups and the disk-heavy TIFF imports.
        open_groups, pending = {}, {}
        failure = None
        while True:
            if failure is None:
                while len(open_groups) < 2 and (index := next(indexes, None)) is not None:
                    if not reuse_group(index):
                        open_groups[index] = (iter(groups[index]), {})
                for index, (ordinals, _) in open_groups.items():
                    for ordinal in islice(ordinals, workers - len(pending)):
                        pending[executor.submit(pack_tiff, ordinal)] = index, ordinal
            if not pending:
                if failure is not None:
                    raise failure
                return
            completed, _ = wait(pending, return_when=FIRST_COMPLETED)
            for future in completed:
                index, ordinal = pending.pop(future)
                try:
                    result = future.result()
                except Exception as error:
                    # Preserve completed independent groups before propagating the first failure.
                    if failure is None:
                        failure = error
                    continue
                _, results = open_groups[index]
                results[ordinal] = result
                if len(results) == len(groups[index]):
                    save_group(index, (results[ordinal] for ordinal in groups[index]))
                    del open_groups[index]

    with rasterio.Env(GDAL_CACHEMAX=256 * 1024**2), ThreadPoolExecutor(max_workers=workers) as executor:
        indexes = iter(range(first, stop))
        if source == "nz" and workers > 1:
            # NZ groups contain one large TIFF each. Commit finished groups as their workers free up.
            pending = {executor.submit(pack_group, index, map) for index in islice(indexes, workers)}
            while pending:
                completed, pending = wait(pending, return_when=FIRST_COMPLETED)
                for future in completed:
                    future.result()
                pending.update(executor.submit(pack_group, index, map) for index in islice(indexes, len(completed)))
        elif overlap_usgs and workers > 1:
            pack_usgs_groups(executor, indexes)
        else:
            for index in indexes:
                pack_group(index, executor.map)
    finish_shard(client, source, etag, ordinals, groups, keys, target)


def run():
    task = json.loads(Path(__file__).with_name("stage-regional-build.json").read_bytes())
    entries = load_regional_sources()
    client = r2_client(Session())
    if task["action"] in ("stage-release-index", "verify-release-index"):
        assemble_index(client, task, entries)
        return
    (source,) = selected_sources(task["source"], entries)
    entry = entries[source]
    if task["action"] == "native-pack":
        from stage_native_lerc import stage_native_shard

        parts = task["parts"]
        if not isinstance(parts, list) or not 1 <= len(parts) <= 64:
            raise ReleaseError("Expected a bounded set of native TIFF intervals.")
        for shard, first, stop in parts:
            stage_native_shard(client, entry, shard, shard_count(entry), first=first, stop=stop)
    elif task["action"] == "native-index":
        from stage_native_lerc import index_native_source

        index_native_source(client, entry)
    elif task["action"] == "pack":
        import_groups(client, entry, task)
    elif task["action"] == "whole":
        verified_archive(client, entry)
        shard = task["shard"]
        shards = shard_count(entry)
        if type(shard) is not int or not 0 <= shard < shards:
            raise ReleaseError(f"Invalid canonical shard for {source}.")
        if source in UK_SOURCES:
            verify_grid(client)
        import_shard(client, entry, shard, shards)
    elif task["action"] == "check":
        verified_archive(client, entry)
    elif task["action"] == "index":
        _, etag, _ = verified_archive(client, entry)
        shards = shard_count(entry)
        for shard in range(shards):
            ordinals, groups, keys = shard_groups(entry, shard)
            key = receipt_key(entry, shard, shards)
            if checked_receipt(client, key, source, ordinals) is None:
                finish_shard(client, source, etag, ordinals, groups, keys, key)
                if checked_receipt(client, key, source, ordinals) is None:
                    raise ReleaseError(f"Missing canonical receipt at {key}.")
        index_source(client, entry)
    else:
        raise ReleaseError("Unknown regional staging task.")


if __name__ == "__main__":
    try:
        run()
    except (ReleaseError, TransferError, ValueError, KeyError) as error:
        sys.exit(str(error))
    except ClientError as error:
        status = error.response["ResponseMetadata"]["HTTPStatusCode"]
        sys.exit(f"R2 {error.operation_name} returned HTTP {status}.")
    except (BotoCoreError, OSError) as error:
        sys.exit(f"Regional staging failed with {type(error).__name__}.")
