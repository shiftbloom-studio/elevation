"""Reconcile each active regional raster object in R2 with its canonical TIFF receipt."""
from concurrent.futures import ThreadPoolExecutor, as_completed
from collections import defaultdict
import base64
import json
from pathlib import Path

from botocore.session import Session
from import_regional import MAX_RECEIPT_BYTES
from packed_raster import r2_client
from regional_index import INDEX_KEY, SUBDIVISIONS, read_json, valid_raster, verify_region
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
    members = {int(name.split(".")[0]): False for name in expected}
    if len(members) != count:
        raise ValueError(f"{source}: duplicate member IDs across formats.")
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
    return (tiffs, count, total), members


def verify_routing(client, manifest, members):
    root = f"{manifest['release']}/index/"
    paths = []
    children = defaultdict(set)
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=root):
        for item in page.get("Contents", []):
            key = item["Key"]
            matched = INDEX_KEY.fullmatch(key[len(root):])
            if not matched:
                raise ValueError(f"Unexpected index key {key}.")
            south, west, y, x = matched.groups()
            degree = (int(south), int(west))
            if y is not None:
                children[degree].add(int(y) * SUBDIVISIONS + int(x))
            paths.append((key, degree, y is None))
    if len(paths) != manifest["indexCount"]:
        raise ValueError("Count of reachable index objects changed.")

    layers = {layer["id"]: layer for layer in manifest["layers"]}
    resolutions = {source: set(layer.get("resolutions", [layer["resolution"]])) for source, layer in layers.items()}

    def check(path):
        key, degree, parent = path
        data = read_json(client, key)
        if parent and children.get(degree):
            mask = bytearray((SUBDIVISIONS ** 2 + 7) // 8)
            for bit in children[degree]:
                mask[bit // 8] |= 1 << (bit % 8)
            if data != {"children": base64.b64encode(mask).decode("ascii")}:
                raise ValueError(f"Missing or orphaned child index at {key}.")
            return 0
        if set(data) != {"rasters"} or not isinstance(data["rasters"], list) or not data["rasters"]:
            raise ValueError(f"Leaf {key} has no valid raster list.")
        seen = set()
        for record in data["rasters"]:
            source, member = record[:2]
            if (source not in members or member not in members[source] or (source, member) in seen
                    or not valid_raster(record, layers[source], resolutions[source])):
                raise ValueError(f"Invalid or missing raster {source}/{member} referenced by {key}.")
            seen.add((source, member))
            members[source][member] = True
        return len(seen)

    with ThreadPoolExecutor(max_workers=8) as pool:
        references = sum(pool.map(check, paths))
    for source, flags in members.items():
        if not all(flags.values()):
            raise ValueError(f"{source}: the live index omits an available runtime raster.")
    print(f"Verified every routing pointer and {references:,} raster references in all {len(paths):,} indexes.", flush=True)


def main():
    client = r2_client(Session())
    entries = load_regional_sources()
    plan = json.loads(Path(__file__).with_name("workers-regional-release.json").read_bytes())
    active = plan["sources"].split(",")
    native = set(plan["nativeSources"].split(","))
    result = verify_region(client, plan["release"], entries, native_sources=native)
    assert set(result["sourceIds"]) == set(active)
    totals = [0, 0, 0]
    members = {}
    errors = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        running = {pool.submit(verify_source, client, entries[s], s in native): s for s in active}
        for future in as_completed(running):
            try:
                counts, members[running[future]] = future.result()
                totals = [a + b for a, b in zip(totals, counts, strict=True)]
            except Exception as error:
                print(f"{running[future]}: {type(error).__name__}: {error}", flush=True)
                errors.append(running[future])
    if errors:
        raise ValueError(f"Failed active inventories: {sorted(errors)}")
    assert (totals[1], totals[2]) == (result["tileCount"], result["packedBytes"])
    verify_routing(client, result, members)
    print(f"{len(active)} active inventories verified: {totals[0]} source TIFFs, {totals[1]} checked runtime objects, {totals[2]} bytes.")


if __name__ == "__main__":
    main()
