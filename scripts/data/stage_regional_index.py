"""Publish large cumulative regional indexes in resumable Workers Builds previews."""

import argparse
import base64
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import re
from pathlib import Path
from random import uniform
from time import monotonic, sleep

from botocore.exceptions import ClientError
from botocore.session import Session

from import_regional import publish_json, read_json
from packed_raster import r2_client, read_remote
from r2_release import MANIFEST_MAX_BYTES, ReleaseError
from regional_index import (
    encode_json, INDEX_KEY, load_descriptors, publish_bin, put_json,
    read_json as checked_index, valid_release, verify_index_inventory, verify_region,
)
from regional_sources import load_regional_sources, selected_sources
from transfer_glo30_archive import BUCKET


DEGREES_PER_BATCH = 24
PREVIEW_BUDGET_SECONDS = 10 * 60
COPY_WORKERS = 24
COMPILER_FILES = ("regional_index.py", "regional_grid.py", "r2_release.py")
SINGLE_PART_ETAG = re.compile(r'"[0-9a-f]{32}"')


def current_compiler():
    directory = Path(__file__).parent
    return {name: hashlib.sha256((directory / name).read_bytes()).hexdigest() for name in COMPILER_FILES}


def compiler_matches(previous, current):
    if previous == current:
        return True
    # The sole index-module change in 3b0c0d2 rejects malformed packedMembers in a descriptor.
    # It does not change any accepted input, degree assignment, sorting, serialization or size limit.
    before = "37b099f39f981dab984c9808b84fd98ee2e1277f64a59fad4934993691d6768c"
    after = "56c232ca414703225a94be30107ad66ea680437218a191caa53687095d4fdba6"
    return current["regional_index.py"] == after and previous == {**current, "regional_index.py": before}


def index_objects(client, release, degrees):
    """List the immutable JSON objects of the selected degree bins, grouped by degree."""
    root = f"{release}/index/"
    objects = defaultdict(dict)
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=root):
        for item in page.get("Contents", []):
            suffix = item["Key"][len(root):]
            match = INDEX_KEY.fullmatch(suffix)
            if not match:
                raise ReleaseError(f"Unexpected regional index key at {item['Key']}.")
            degree = int(match[1]), int(match[2])
            if degree not in degrees:
                continue
            etag, size = item["ETag"], item["Size"]
            if not SINGLE_PART_ETAG.fullmatch(etag) or not 1 <= size <= MANIFEST_MAX_BYTES or suffix in objects[degree]:
                raise ReleaseError(f"Invalid immutable regional index object at {item['Key']}.")
            objects[degree][suffix] = (etag, size)
    return objects


def add_copy_condition(params, **kwargs):
    # R2 evaluates this header against the destination at commit time, independently of CopySourceIfMatch.
    params["headers"]["cf-copy-destination-if-none-match"] = "*"


def copy_index(client, previous, release, item):
    suffix, (etag, size) = item
    key = f"{release}/index/{suffix}"
    for attempt in range(3):
        try:
            response = client.copy_object(Bucket=BUCKET, Key=key,
                                          CopySource={"Bucket": BUCKET, "Key": f"{previous}/index/{suffix}"},
                                          CopySourceIfMatch=etag)
        except ClientError as error:
            status = error.response["ResponseMetadata"]["HTTPStatusCode"]
            code = error.response.get("Error", {}).get("Code")
            throttled = status == 429 or (status in (200, 500, 502, 503, 504)
                                          and code in {"ServiceUnavailable", "SlowDown", "Throttling", "ThrottlingException"})
            if status not in (409, 412) and not throttled:
                raise
            # A request can have committed before the service returned a failure.
            head = read_remote(client.head_object, key)
            if head is not None:
                if (head.get("ETag"), head.get("ContentLength")) != (etag, size):
                    raise ReleaseError(f"Conflicting source or destination for regional index {key}.") from error
                return
            if not throttled:
                raise ReleaseError(f"Conflicting source or destination for regional index {key}.") from error
            if attempt == 2:
                raise
            delay = 2 ** (attempt + 1) + uniform(0, 2)
            print(f"R2 throttled the conditional copy of {key}; retrying after {delay:.1f} seconds.", flush=True)
            sleep(delay)
        else:
            if response.get("CopyObjectResult", {}).get("ETag") != etag:
                raise ReleaseError(f"R2 copied different bytes at {key}.")
            return



def inherited_degrees(active, manifest, bins, added, compiler):
    if active.get("resolutionBasis") != manifest.get("resolutionBasis") or not compiler_matches(compiler, current_compiler()):
        return set()
    return {degree for degree, records in bins.items() if not any(layer["id"] in added for layer, _, _ in records)}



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


def assemble_index(client, task, entries, *, stripe=None):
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
    unchanged = inherited_degrees(active, manifest, bins, added, task.get("previousIndexCompiler"))
    old_objects = index_objects(client, previous, unchanged) if unchanged else {}
    existing = index_objects(client, release, unchanged) if unchanged else {}
    for degree in unchanged:
        if f"{degree[0]}/{degree[1]}.json" not in old_objects.get(degree, {}):
            raise ReleaseError(f"Missing original regional index for unchanged degree {degree}.")
        for suffix, signature in existing.get(degree, {}).items():
            if old_objects[degree].get(suffix) != signature:
                raise ReleaseError(f"Unexpected existing index at {release}/index/{suffix}.")
    if unchanged:
        client.meta.events.register("before-call.s3.CopyObject", add_copy_condition, unique_id="immutable-regional-copy")
        print(f"{release}: reusing {sum(map(len, old_objects.values()))} immutable index objects for "
              f"{len(unchanged)}/{len(degrees)} degrees.", flush=True)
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
    with ThreadPoolExecutor(max_workers=8) as executor, ThreadPoolExecutor(max_workers=COPY_WORKERS) as copies:
        # Zero-based even and odd checkpoint numbers own disjoint, deterministic degree bins.
        indexes = range(len(batches)) if stripe is None else range(stripe, len(batches), 2)
        for index in indexes:
            batch = batches[index]
            key = keys[index]
            if key in present:
                continue
            if monotonic() >= deadline:
                print(f"{release}: {len(present)}/{len(batches)} index checkpoints ready.", flush=True)
                return
            retained = sum(len(old_objects.get(degree, {})) for degree in batch)
            missing = [item for degree in batch for item in old_objects.get(degree, {}).items()
                       if item[0] not in existing.get(degree, {})]
            copying = copies.map(lambda item: copy_index(client, previous, release, item), missing)
            changed = [degree for degree in batch if degree not in unchanged]
            count = retained + sum(executor.map(lambda degree: publish_bin(client, release, degree, bins[degree]), changed))
            list(copying)
            publish_json(client, key, {
                "schema": 1, "identity": identity, "batch": index, "degrees": [list(degree) for degree in batch],
                "indexCount": count,
            })
            present.add(key)
            print(f"Verified {release} index checkpoint {index + 1}/{len(batches)}.", flush=True)

        if stripe is not None:
            return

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
    if unchanged and index_objects(client, release, unchanged) != old_objects:
        raise ReleaseError("The inherited regional indexes differ from their verified previous release.")
    verify_children(client, release, degrees)
    manifest.update(release=release, indexCount=index_count)
    put_json(client, f"{release}/manifest.json", encode_json(manifest))
    check_published_region(client, release, sources, entries, native_sources)


if __name__ == "__main__":
    plan = json.loads(Path(__file__).with_name("workers-regional-release.json").read_bytes())
    if not plan.get("requireStaged"):
        raise SystemExit("Select a checkpointed regional release.")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("stage", "stage-even", "stage-odd", "ready"))
    args = parser.parse_args()
    client = r2_client(Session(), connections=COPY_WORKERS)
    entries = load_regional_sources()
    if args.mode == "ready":
        check_published_region(client, plan["release"], plan["sources"].split(","), entries,
                               plan["nativeSources"].split(","))
    else:
        assemble_index(client, plan, entries, stripe={"stage-even": 0, "stage-odd": 1}.get(args.mode))
