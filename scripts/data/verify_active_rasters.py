"""Reconcile each active regional raster object in R2 with its canonical TIFF receipt."""
from concurrent.futures import ThreadPoolExecutor, as_completed
from collections import defaultdict
import base64
import hashlib
import json
from pathlib import Path

from botocore.session import Session
from import_regional import MAX_RECEIPT_BYTES, degree_bins
from packed_raster import r2_client
from regional_grid import RESOLUTION_CORRECTIONS
from regional_index import INDEX_KEY, SUBDIVISIONS, child_bins, encode_json, read_json, valid_raster, verify_region
from regional_sources import load_regional_sources, native_raster_release, raster_release, shard_count
from stage_native_lerc import MEMBER_STRIDE, native_tiff_metadata
from transfer_glo30_archive import BUCKET, regional_archive, verify_index, verify_metadata
from verify_packed_pixels import verify_live_pixels


def record_digest(record):
    return int.from_bytes(hashlib.sha256(encode_json(record)).digest(), "big")


def expected_leaves(record, split_degrees):
    for south, west in degree_bins(record[2:6]):
        if (south, west) in split_degrees:
            for y, x in child_bins([record], south, west):
                yield south, west, y, x
        else:
            yield south, west, None, None


def published_record(record, layer, ground_resolution):
    corrections = RESOLUTION_CORRECTIONS.get(layer["id"], {}) if ground_resolution else {}
    resolution = record[13] if len(record) > 13 and record[13] is not None else layer["resolution"]
    if resolution in corrections:
        return [*record[:13], *([None] * max(0, 13 - len(record))), corrections[resolution], *record[14:]]
    return record


def verify_source(client, entry, native, split_degrees, ground_resolution):
    source = entry["source"]
    archive = regional_archive(entry)
    head = client.head_object(Bucket=BUCKET, Key=archive.key)
    verify_metadata(archive, head, head["ETag"])
    rows = verify_index(client, archive, client.head_object(Bucket=BUCKET, Key=archive.index_key), head["ETag"])

    release = native_raster_release(entry) if native else raster_release(entry)
    descriptor = read_json(client, f"{release}/source.json")
    layer = descriptor["layer"]
    resolutions = set(layer.get("resolutions", [layer["resolution"]]))
    if layer.get("id") != source or layer.get("rasterRelease") != release:
        raise ValueError(f"{source}: descriptor names a different release.")
    if native and layer.get("nativeArchive") != {"key": archive.key, "etag": head["ETag"], "size": head["ContentLength"]}:
        raise ValueError(f"{source}: descriptor differs from the stored original.")
    packed_members = set()
    shards = shard_count(entry)
    missing_native = set(range(entry["tiffCount"])) if native else set()
    expected = {}
    routing = defaultdict(int)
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
            if name in expected or not valid_raster(record, layer, resolutions) or size <= 0:
                raise ValueError(f"{source}: inconsistent object receipt for {name}.")
            expected[name] = size
            if native:
                ordinal, remainder = divmod(record[1], MEMBER_STRIDE)
                if remainder or ordinal % shards != shard or ordinal not in missing_native:
                    raise ValueError(f"{source}: duplicate or misplaced TIFF member at {name}.")
                missing_native.remove(ordinal)
            published = published_record(record, layer, ground_resolution)
            digest = record_digest(published)
            leaves = list(expected_leaves(published, split_degrees))
            if not leaves:
                raise ValueError(f"{source}: {name} has no reachable geographic footprint.")
            for leaf in leaves:
                routing[leaf] += digest

    for ordinal in sorted(missing_native):
        _, _, blocks = native_tiff_metadata(client, archive, head["ETag"], rows[ordinal])
        if any(length for _, length in blocks):
            raise ValueError(f"{source}: nonempty original TIFF {ordinal} is missing from the index.")
    if missing_native:
        print(f"{source}: reread {len(missing_native)} omitted original TIFFs, all with zero populated blocks. "
              f"Ordinals: {sorted(missing_native)}", flush=True)
    count, total = len(expected), sum(expected.values())
    if len({int(name.split(".")[0]) for name in expected}) != count:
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
    return (tiffs, count, total), routing


def list_routing(client, manifest):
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
            cell = (*degree, int(y), int(x)) if y is not None else (*degree, None, None)
            paths.append((key, cell))
    if len(paths) != manifest["indexCount"]:
        raise ValueError("Count of reachable index objects changed.")
    if not set(children) <= {cell[:2] for _, cell in paths if cell[2] is None}:
        raise ValueError("A child index has no parent degree.")
    return paths, children


def verify_routing(client, manifest, paths, children, expected):
    layers = {layer["id"]: layer for layer in manifest["layers"]}
    resolutions = {source: set(layer.get("resolutions", [layer["resolution"]])) for source, layer in layers.items()}
    leaves = {cell for _, cell in paths if cell[2] is not None or cell[:2] not in children}
    if leaves != expected.keys():
        raise ValueError(f"Routing leaf coverage differs from original footprints by {len(leaves ^ expected.keys())} cells.")

    def check(path):
        key, cell = path
        degree = cell[:2]
        data = read_json(client, key)
        if cell[2] is None and children.get(degree):
            mask = bytearray((SUBDIVISIONS ** 2 + 7) // 8)
            for bit in children[degree]:
                mask[bit // 8] |= 1 << (bit % 8)
            if data != {"children": base64.b64encode(mask).decode("ascii")}:
                raise ValueError(f"Missing or orphaned child index at {key}.")
            return 0
        if set(data) != {"rasters"} or not isinstance(data["rasters"], list) or not data["rasters"]:
            raise ValueError(f"Leaf {key} has no valid raster list.")
        seen = set()
        digest_sum = 0
        for record in data["rasters"]:
            source, member = record[:2]
            if (source not in layers or (source, member) in seen
                    or not valid_raster(record, layers[source], resolutions[source])):
                raise ValueError(f"Invalid or missing raster {source}/{member} referenced by {key}.")
            seen.add((source, member))
            digest_sum += record_digest(record)
        if digest_sum != expected[cell]:
            raise ValueError(f"Raster records differ from the original shard footprints or metadata at {key}.")
        return len(seen)

    with ThreadPoolExecutor(max_workers=24) as pool:
        references = sum(pool.map(check, paths))
    print(f"Matched every routing pointer, full record and geographic footprint for {references:,} references in all {len(paths):,} indexes.", flush=True)


def verify_completed_uploads(client, entries, sources):
    for source in sorted(sources):
        archive = regional_archive(entries[source])
        prefix = f"sources/{source}/"
        pages = client.get_paginator("list_multipart_uploads").paginate(Bucket=BUCKET, Prefix=prefix)
        open_keys = [row["Key"] for page in pages for row in page.get("Uploads", [])]
        if archive.key in open_keys:
            raise ValueError(f"{source}: the completed original still has an open upload.")
        pages = client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=prefix)
        archives = {row["Key"]: row["Size"] for page in pages for row in page.get("Contents", [])
                    if row["Key"].endswith(".tar")}
        if archives.pop(archive.key, None) != archive.size:
            raise ValueError(f"{source}: completed archive missing from R2 storage inventory.")
        if archives or open_keys:
            print(f"{source}: additional archive snapshots or open transfers on other keys: "
                  f"{json.dumps(archives, sort_keys=True)}, {sorted(open_keys)}.", flush=True)
    print(f"Verified that all {len(sources)} selected original archives are closed and individually listed in R2.", flush=True)


def main():
    client = r2_client(Session(), connections=24)
    entries = load_regional_sources()
    plan = json.loads(Path(__file__).with_name("workers-regional-release.json").read_bytes())
    active = plan["sources"].split(",")
    native = set(plan["nativeSources"].split(","))
    restored = {c["sourceId"] for c in json.loads(Path(__file__).with_name("recovery-reference-cells.json").read_bytes())}
    assert len(restored) == 20 and restored <= native
    verify_completed_uploads(client, entries, restored)
    result = verify_region(client, plan["release"], entries, native_sources=native)
    assert set(result["sourceIds"]) == set(active)
    totals = [0, 0, 0]
    paths, children = list_routing(client, result)
    expected_routing = defaultdict(int)
    errors = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        running = {pool.submit(verify_source, client, entries[s], s in native, children, result.get("resolutionBasis") == "ground-v1"): s for s in active}
        for future in as_completed(running):
            try:
                counts, routing = future.result()
                for leaf, digest_sum in routing.items():
                    expected_routing[leaf] += digest_sum
                totals = [a + b for a, b in zip(totals, counts, strict=True)]
            except Exception as error:
                print(f"{running[future]}: {type(error).__name__}: {error}", flush=True)
                errors.append(running[future])
    if errors:
        raise ValueError(f"Failed active inventories: {sorted(errors)}")
    assert (totals[1], totals[2]) == (result["tileCount"], result["packedBytes"])
    verify_routing(client, result, paths, children, expected_routing)
    print(f"{len(active)} active inventories verified: {totals[0]} source TIFFs, {totals[1]} checked runtime objects, {totals[2]} bytes.")


if __name__ == "__main__":
    main()
