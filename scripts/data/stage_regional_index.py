"""Publish large cumulative regional indexes in resumable Workers Builds previews."""

from concurrent.futures import ThreadPoolExecutor
import hashlib
from time import monotonic

from import_regional import publish_json, read_json
from packed_raster import read_remote
from r2_release import ReleaseError
from regional_index import encode_json, load_descriptors, publish_bin, put_json, valid_release, verify_index_inventory, verify_region
from regional_sources import selected_sources
from transfer_glo30_archive import BUCKET


DEGREES_PER_BATCH = 24
PREVIEW_BUDGET_SECONDS = 10 * 60


def check_published_region(client, release, expected, entries, native_sources):
    manifest = verify_region(client, release, entries, native_sources=native_sources)
    if manifest["sourceIds"] != sorted(expected):
        raise ReleaseError(f"Unexpected regional source inventory at {release}.")
    return manifest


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
    if task["action"] == "verify-release-index":
        check_published_region(client, release, sources, entries, native_sources)
        return
    if read_remote(client.head_object, f"{release}/manifest.json") is not None:
        check_published_region(client, release, sources, entries, native_sources)
        return

    active = verify_region(client, previous, entries)
    if not set(active["sourceIds"]).issubset(sources):
        raise ReleaseError("The staged release would remove an active regional source.")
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
    manifest.update(release=release, indexCount=index_count)
    put_json(client, f"{release}/manifest.json", encode_json(manifest))
    check_published_region(client, release, sources, entries, native_sources)
