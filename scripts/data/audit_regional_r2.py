"""Read the pinned archives, candidate staging inventory and active regional release."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
import json
import re
from pathlib import Path

from botocore.session import Session

from packed_raster import r2_client
from regional_index import verify_region
from regional_sources import load_regional_sources, native_raster_release, raster_release
from transfer_glo30_archive import Archive, BUCKET, verify_index, verify_metadata


def inventory(client, entry):
    source = entry["source"]
    archive = Archive(source, entry["size"], entry["md5"], entry["tiffCount"], entry["etag"],
                      sha256=entry.get("sha256"))
    def objects(prefix):
        for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=prefix):
            yield from page.get("Contents", [])
    source_keys = {item["Key"] for item in objects(f"sources/{source}/")}
    archive_present = archive.key in source_keys
    index_present = archive.index_key in source_keys
    if archive_present:
        head = client.head_object(Bucket=BUCKET, Key=archive.key)
        verify_metadata(archive, head, head["ETag"])
        if index_present:
            verify_index(client, archive, client.head_object(Bucket=BUCKET, Key=archive.index_key), head["ETag"])

    staged = Counter()
    for prefix in (raster_release(entry), native_raster_release(entry)):
        for item in objects(prefix + "/"):
            suffix = item["Key"][len(prefix) + 1:]
            if suffix == "source.json":
                staged["descriptors"] += 1
            elif suffix.startswith("shards/"):
                staged["shardRecords"] += 1
            else:
                staged["otherDerived"] += 1

    uploads = []
    for page in client.get_paginator("list_multipart_uploads").paginate(Bucket=BUCKET, Prefix=archive.key):
        for upload in page.get("Uploads", []):
            if upload["Key"] != archive.key:
                continue
            sizes = [part["Size"] for page in client.get_paginator("list_parts").paginate(
                Bucket=BUCKET, Key=archive.key, UploadId=upload["UploadId"]
            ) for part in page.get("Parts", [])]
            uploads.append({"parts": len(sizes), "bytes": sum(sizes), "initiated": upload["Initiated"].isoformat()})
    checkpoints = []
    for item in objects(f"transfer-regional-v1/{source}/{entry['md5']}/"):
        match = re.fullmatch(r".+/([0-9]+)/([0-9]{5})\.json", item["Key"])
        if match:
            checkpoints.append((min(entry["size"], int(match[1]) * int(match[2])), item["Size"]))
    return {"verifiedCheckpointBytes": max((row[0] for row in checkpoints), default=0),
            "checkpointObjectBytes": sum(row[1] for row in checkpoints), "source": source, "snapshot": entry["md5"], "archive": archive_present, "index": index_present,
            "staging": dict(staged), "multipart": uploads}


def main():
    client = r2_client(Session())
    entries = load_regional_sources()
    plan = json.loads(Path(__file__).with_name("workers-regional-release.json").read_bytes())
    active = set(plan["sources"].split(","))
    result = verify_region(client, plan["release"], entries, native_sources=plan["nativeSources"].split(","))
    if active != set(result["sourceIds"]):
        raise ValueError("Production release and configured source IDs differ.")
    candidates = [e for source, e in entries.items() if source not in active and (not e.get("hold") or source == "us1db")]
    # The independent full-stream check in Actions run 47679296900 measured this same-size-class snapshot.
    candidates.append({**entries["us1db"], "size": 452936294400, "md5": "250c96eca88b0fe2f64f7ff0c0dc43b5",
                       "sha256": "db2af91392115f00d02074dadc1614025fe26969e23ff38d1f59c029bd858a97"})
    with ThreadPoolExecutor(max_workers=8) as pool:
        rows = list(pool.map(lambda entry: inventory(client, entry), candidates))
    for row in rows:
        print(json.dumps(row, sort_keys=True))
    assert len(active) == 96 and len(rows) == 21
    print("Read-only R2 inventory complete.")


if __name__ == "__main__":
    main()
