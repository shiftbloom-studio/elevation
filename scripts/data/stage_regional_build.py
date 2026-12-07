"""Pack a bounded set of native TIFFs from a verified private R2 archive."""

from concurrent.futures import ThreadPoolExecutor
from itertools import chain
import json
from pathlib import Path
import re
import shutil
import sys
from tempfile import gettempdir
from time import monotonic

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
    present = set()
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=keys[0].rsplit("/", 1)[0] + "/"):
        present.update(item["Key"] for item in page.get("Contents", []))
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


def layout_groups(entry, shard):
    shards = shard_count(entry)
    ordinals = range(shard, entry["tiffCount"], shards)
    size = group_width(entry)
    groups = [ordinals[start:start + size] for start in range(0, len(ordinals), size)]
    prefix = f"{raster_release(entry)}/shards/bulk-v1/{shard}-of-{shards}"
    keys = [f"{prefix}/{number}.json" for number in range(len(groups))]
    return ordinals, groups, keys


def import_groups(client, entry, task, *, verified=None, deadline=None, packed_keys=None):
    source = entry["source"]
    shards = shard_count(entry)
    shard = task["shard"]
    if type(shard) is not int or not 0 <= shard < shards:
        raise ReleaseError(f"Invalid canonical shard for {source}.")
    ordinals, groups, keys = layout_groups(entry, shard)
    first, stop = task["first"], task["stop"]
    if type(first) is not int or type(stop) is not int or not 0 <= first < stop <= len(groups):
        raise ReleaseError(f"Invalid checkpoint interval for {source} shard {shard}.")
    target = receipt_key(entry, shard, shards)
    if checked_receipt(client, target, source, ordinals) is not None:
        print(f"Reused verified canonical shard {target}.", flush=True)
        return 0
    if source in UK_SOURCES:
        verify_grid(client)
    archive, etag, rows = verified if verified is not None else verified_archive(client, entry)
    largest = max(rows[ordinal][2] for ordinal in chain.from_iterable(groups[first:stop]))
    disk = shutil.disk_usage(gettempdir()).free
    if largest + MAX_PACKED_BYTES + 512 * 1024**2 > disk:
        raise ReleaseError(f"A {largest:,}-byte TIFF of {source} exceeds this build's available workspace.")
    workers = min(8 if largest < 32 * 1024**2 else 4, max(1, (disk - 512 * 1024**2) // (largest + MAX_PACKED_BYTES)))
    print(f"Processing {source} shard {shard + 1}/{shards}, groups {first + 1}–{stop}/{len(groups)}, "
          f"{workers} workers, largest TIFF {largest:,} bytes.", flush=True)
    completed = 0
    with rasterio.Env(GDAL_CACHEMAX=256 * 1024**2), ThreadPoolExecutor(max_workers=workers) as executor:
        for index in range(first, stop):
            key, group = keys[index], groups[index]
            if checked_receipt(client, key, source, group, etag) is None:
                if deadline is not None and monotonic() >= deadline:
                    print(f"Paused {source} before group {index + 1}; saved checkpoints are reusable.", flush=True)
                    return completed
                projections, rasters = {}, []
                for definitions, windows in executor.map(
                    lambda ordinal: import_tiff(client, archive, entry, ordinal, rows[ordinal], archive_etag=etag, packed_keys=packed_keys),
                    group,
                ):
                    add_projections(projections, definitions)
                    rasters.extend(windows)
                publish_json(client, key, {
                    "source": source, "tiffCount": len(group), "ordinals": list(group),
                    "archiveEtag": etag, "projections": projections, "rasters": rasters,
                })
                completed += 1
            print(f"Verified {source} shard {shard + 1}/{shards} group {index + 1}/{len(groups)}.", flush=True)
    finish_shard(client, source, etag, ordinals, groups, keys, target)
    return completed


def import_next_pl1(client, entry, task):
    if entry["source"] != "pl1":
        raise ReleaseError("The lazy Poland build accepts only PL1.")
    shards = shard_count(entry)
    start_shard, stop_shard = task.get("startShard", 0), task.get("stopShard", shards)
    if type(start_shard) is not int or type(stop_shard) is not int or not 0 <= start_shard < stop_shard <= shards:
        raise ReleaseError("The PL1 preview needs a valid half-open canonical shard range.")
    deadline = monotonic() + 11 * 60
    archive, etag, rows = verified_archive(client, entry)
    prefix = f"{raster_release(entry)}/shards/bulk-v1/"
    checkpoints = set()
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=prefix):
        checkpoints.update(item["Key"] for item in page.get("Contents", []))
    packed_keys = set()
    prefix = f"{raster_release(entry)}/rasters/pl1/"
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=prefix):
        packed_keys.update(item["Key"] for item in page.get("Contents", []))
    available_groups = 26
    available_bytes = 8_000_000_000
    for shard in range(start_shard, stop_shard):
        ordinals, groups, keys = layout_groups(entry, shard)
        target = receipt_key(entry, shard, shards)
        if checked_receipt(client, target, "pl1", ordinals) is not None:
            continue
        missing = [number for number, key in enumerate(keys) if key not in checkpoints]
        if not missing:
            finish_shard(client, "pl1", etag, ordinals, groups, keys, target)
            continue
        if available_groups <= 0 or available_bytes <= 0 or monotonic() >= deadline:
            break
        chosen, size = [], 0
        for number in missing[:available_groups]:
            group_bytes = sum(rows[ordinal][2] for ordinal in groups[number])
            if size + group_bytes > available_bytes:
                break
            chosen.append(number)
            size += group_bytes
        if not chosen:
            break
        completed = import_groups(client, entry, {
            "shard": shard, "first": chosen[0], "stop": chosen[-1] + 1,
        }, verified=(archive, etag, rows), deadline=deadline, packed_keys=packed_keys)
        if completed < len(chosen):
            break
        available_groups -= completed
        available_bytes -= size
    else:
        if all(checked_receipt(client, receipt_key(entry, shard, shards), "pl1",
                               range(shard, entry["tiffCount"], shards)) is not None for shard in range(shards)):
            index_source(client, entry)


def run():
    task = json.loads(Path(__file__).with_name("stage-regional-build.json").read_bytes())
    entries = load_regional_sources()
    (source,) = selected_sources(task["source"], entries)
    entry = entries[source]
    client = r2_client(Session())
    if task["action"] == "pack":
        import_groups(client, entry, task)
    elif task["action"] == "next-pl1":
        import_next_pl1(client, entry, task)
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
        verified_archive(client, entry)
        for shard in range(shard_count(entry)):
            ordinals = range(shard, entry["tiffCount"], shard_count(entry))
            key = receipt_key(entry, shard, shard_count(entry))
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
