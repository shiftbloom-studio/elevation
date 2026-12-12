"""Reconcile each active regional raster object in R2 with its canonical TIFF receipt."""
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
from pathlib import Path

from botocore.session import Session
from import_regional import MAX_RECEIPT_BYTES
from packed_raster import r2_client
from regional_index import read_json, verify_region
from regional_sources import load_regional_sources, native_raster_release, raster_release, shard_count
from transfer_glo30_archive import BUCKET, regional_archive, verify_index, verify_metadata
from verify_packed_pixels import verify_live_pixels


def verify_source(client, entry, native):
    source = entry["source"]
    archive = regional_archive(entry)
    head = client.head_object(Bucket=BUCKET, Key=archive.key)
    verify_metadata(archive, head, head["ETag"])
    verify_index(client, archive, client.head_object(Bucket=BUCKET, Key=archive.index_key), head["ETag"])

    release = native_raster_release(entry) if native else raster_release(entry)
    descriptor = read_json(client, f"{release}/source.json")
    layer = descriptor["layer"]
    if layer.get("id") != source or layer.get("rasterRelease") != release:
        raise ValueError(f"{source}: descriptor names a different release.")
    if native and layer.get("nativeArchive") != {"key": archive.key, "etag": head["ETag"], "size": head["ContentLength"]}:
        raise ValueError(f"{source}: descriptor differs from the stored original.")
    packed_members = set()
    shards = shard_count(entry)
    expected = {}
    tiffs = 0
    for shard in range(shards):
        receipt = read_json(client, f"{release}/shards/{shard}-of-{shards}.json", MAX_RECEIPT_BYTES)
        if receipt["source"] != source or receipt["tiffCount"] != len(range(shard, entry["tiffCount"], shards)):
            raise ValueError(f"{source}: shard {shard} is incomplete.")
        tiffs += receipt["tiffCount"]
        if native and receipt.get("nativeArchive") != layer["nativeArchive"]:
            raise ValueError(f"{source}: receipt does not reference its original.")
        for item in receipt["rasters"]:
            record, size = item[:2]
            suffix = "g30l" if native else "g30"
            if len(item) != 2:
                if not native or item[2:] != ["g30"]:
                    raise ValueError(f"{source}: unexpected member storage type.")
                suffix = "g30"
                packed_members.add(record[1])
            name = f"{record[1]}.{suffix}"
            if name in expected or record[0] != source or size <= 0:
                raise ValueError(f"{source}: inconsistent object receipt for {name}.")
            expected[name] = size

    count, total = len(expected), sum(expected.values())
    if (count, total) != (descriptor["tileCount"], descriptor["packedBytes"]):
        raise ValueError(f"{source}: descriptor counters disagree with the shard receipts.")
    root = f"{release}/rasters/{source}/"
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=root):
        for obj in page.get("Contents", []):
            name = obj["Key"][len(root):]
            if expected.pop(name, None) != obj["Size"]:
                raise ValueError(f"{source}: unexpected name or size for {name}.")
    if expected:
        raise ValueError(f"{source}: {len(expected)} missing objects, first {next(iter(expected))}.")
    if sorted(packed_members) != layer.get("packedMembers", []):
        raise ValueError(f"{source}: manifest and receipts disagree about exceptional packed members.")
    if source == "us1db":
        verify_live_pixels(client, root, packed_members)
    print(f"{source}: {tiffs} source TIFFs, {count} runtime objects, {total} bytes verified.", flush=True)
    return tiffs, count, total


def main():
    client = r2_client(Session())
    entries = load_regional_sources()
    plan = json.loads(Path(__file__).with_name("workers-regional-release.json").read_bytes())
    active = plan["sources"].split(",")
    native = set(plan["nativeSources"].split(","))
    result = verify_region(client, plan["release"], entries, native_sources=native)
    assert set(result["sourceIds"]) == set(active)
    totals = [0, 0, 0]
    errors = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        running = {pool.submit(verify_source, client, entries[s], s in native): s for s in active}
        for future in as_completed(running):
            try:
                totals = [a + b for a, b in zip(totals, future.result(), strict=True)]
            except Exception as error:
                print(f"{running[future]}: {type(error).__name__}: {error}", flush=True)
                errors.append(running[future])
    if errors:
        raise ValueError(f"Failed active inventories: {sorted(errors)}")
    assert (totals[1], totals[2]) == (result["tileCount"], result["packedBytes"])
    print(f"{len(active)} active inventories verified: {totals[0]} source TIFFs, {totals[1]} checked runtime objects, {totals[2]} bytes.")


if __name__ == "__main__":
    main()
