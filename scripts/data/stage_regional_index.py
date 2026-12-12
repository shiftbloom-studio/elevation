"""Publish large cumulative regional indexes in resumable Workers Builds previews."""

import argparse
import base64
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
from time import monotonic

from botocore.session import Session

from import_regional import publish_json, read_json
from packed_raster import r2_client, read_remote
from r2_release import ReleaseError
from regional_index import (
    encode_json, INDEX_KEY, load_descriptors, publish_bin, put_json,
    read_json as checked_index, valid_release, verify_index_inventory, verify_region,
)
from regional_sources import load_regional_sources, selected_sources
from transfer_glo30_archive import BUCKET


DEGREES_PER_BATCH = 24
PREVIEW_BUDGET_SECONDS = 10 * 60


def check_published_region(client, release, expected, entries, native_sources):
    manifest = verify_region(client, release, entries, native_sources=native_sources)
    if manifest["sourceIds"] != sorted(expected):
        raise ReleaseError(f"Unexpected regional source inventory at {release}.")
    return manifest


def verify_children(client, release, degrees):
    """Prove that every child bit resolves to an actual object before publishing the root manifest."""
    root = f"{release}/index/"
    seen = defaultdict(set)
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=root):
        for item in page.get("Contents", []):
            child = INDEX_KEY.fullmatch(item["Key"][len(root):])
            if child is None:
                raise ReleaseError("Unexpected regional index key during child verification.")
            if child[3] is not None:
                seen[int(child[1]), int(child[2])].add(int(child[3]) * 10 + int(child[4]))
    def verify(degree):
        entry = checked_index(client, f"{root}{degree[0]}/{degree[1]}.json")
        children = entry.get("children")
        if children is None:
            if not isinstance(entry.get("rasters"), list) or not entry["rasters"] or seen.get(degree):
                raise ReleaseError(f"Unexpected direct index or orphaned child at {degree}.")
            return
        bitmap = base64.b64decode(children, validate=True)
        if len(bitmap) != 13 or bitmap[-1] >> 4:
            raise ReleaseError(f"Invalid child bitmap at {degree}.")
        expected = {b for b in range(100) if bitmap[b // 8] & (1 << (b % 8))}
        if not expected or seen.get(degree) != expected:
            raise ReleaseError(f"Missing or unexpected child index at {degree}.")
    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(verify, degrees))


def assemble_index(client, task, entries):
    release, previous = task["release"], task["previousRelease"]
    valid_release(release)
    valid_release(previous)
    if release == previous:
        raise ReleaseError("The target release must have a different immutable R2 prefix.")
    sources = selected_sources(task["sources"], entries)
    native_sources = selected_sources(task["nativeSources"], entries) if task.get("nativeSources") else ()
    if not set(native_sources).issubset(sources):
        raise ReleaseError("Native sources must be part of the staged regional release.")
    if read_remote(client.head_object, f"{release}/manifest.json") is not None:
        check_published_region(client, release, sources, entries, native_sources)
        return

    active = verify_region(client, previous, entries)
    added = set(sources) - set(active["sourceIds"])
    previous_native = {layer["id"] for layer in active["layers"] if "nativeArchive" in layer}
    if (not set(active["sourceIds"]).issubset(sources) or added != set(task["indexes"].split(","))
            or set(native_sources) != previous_native | added):
        raise ReleaseError("Unexpected change to the checked source inventory or native archive selection.")
    bins, manifest = load_descriptors(client, {source: entries[source] for source in sources}, native_sources=native_sources)
    degrees = sorted(bins)
    batches = [degrees[offset:offset + DEGREES_PER_BATCH] for offset in range(0, len(degrees), DEGREES_PER_BATCH)]
    identity = hashlib.sha256(encode_json({"manifest": manifest, "degrees": degrees})).hexdigest()
    prefix = f"{release}/build-index-v1/"
    keys = [f"{prefix}{number}.json" for number in range(len(batches))]
    present = {
        item["Key"]
        for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=prefix)
        for item in page.get("Contents", [])
    }
    if not present.issubset(keys):
        raise ReleaseError("Unexpected staging checkpoint in the target release.")
    deadline = monotonic() + PREVIEW_BUDGET_SECONDS
    with ThreadPoolExecutor(max_workers=8) as executor:
        for index, batch in enumerate(batches):
            key = keys[index]
            if key in present:
                continue
            if monotonic() >= deadline:
                print(f"{release}: {len(present)}/{len(batches)} index checkpoints ready.", flush=True)
                return
            count = sum(executor.map(lambda degree: publish_bin(client, release, degree, bins[degree]), batch))
            publish_json(client, key, {
                "schema": 1, "identity": identity, "batch": index, "degrees": [list(degree) for degree in batch],
                "indexCount": count,
            })
            present.add(key)
            print(f"Verified {release} index checkpoint {index + 1}/{len(batches)}.", flush=True)

        index_count = 0
        for index, checkpoint in enumerate(executor.map(lambda key: read_json(client, key), keys)):
            count = checkpoint.get("indexCount") if isinstance(checkpoint, dict) else None
            if (type(count) is not int or count < len(batches[index])
                    or checkpoint != {"schema": 1, "identity": identity, "batch": index,
                                      "degrees": [list(degree) for degree in batches[index]], "indexCount": count}):
                raise ReleaseError(f"Invalid staged regional index checkpoint at {keys[index]}.")
            index_count += count
    if verify_index_inventory(client, release, bins) != index_count:
        raise ReleaseError("The staged regional index count differs from the verified checkpoint inventory.")
    verify_children(client, release, degrees)
    manifest.update(release=release, indexCount=index_count)
    put_json(client, f"{release}/manifest.json", encode_json(manifest))
    check_published_region(client, release, sources, entries, native_sources)


if __name__ == "__main__":
    plan = json.loads(Path(__file__).with_name("workers-regional-release.json").read_bytes())
    if not plan.get("requireStaged"):
        raise SystemExit("Select a checkpointed regional release.")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("stage", "ready"))
    args = parser.parse_args()
    client = r2_client(Session())
    entries = load_regional_sources()
    if args.mode == "ready":
        check_published_region(client, plan["release"], plan["sources"].split(","), entries,
                               plan["nativeSources"].split(","))
    else:
        assemble_index(client, plan, entries)
