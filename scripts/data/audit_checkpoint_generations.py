"""Read-only cross-check of archive checkpoints against live S3 multipart listings."""
import collections
import hashlib
import json
import re
from concurrent.futures import ThreadPoolExecutor
from botocore.session import Session
from packed_raster import r2_client
from regional_sources import load_regional_sources
from transfer_glo30_archive import BUCKET

SOURCES = ("no", "us1ja", "us1db", "us1eb", "frhd2154b", "us1ia")
ROW = re.compile(r"([0-9a-f]{64})/(\d+)/(\d{5})[.]json")

def investigate(client, entry):
    source, snapshot = entry["source"], entry["md5"]
    root = f"transfer-regional-v1/{source}/{snapshot}/"
    records = collections.defaultdict(list)
    other = 0
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=root):
        for obj in page.get("Contents", []):
            row = ROW.fullmatch(obj["Key"][len(root):])
            if row:
                records[row[1], int(row[2])].append((int(row[3]), obj["LastModified"].isoformat()))
            else:
                other += 1
    key = f"sources/{source}/{snapshot}.tar"
    def active():
        uploads = []
        for page in client.get_paginator("list_multipart_uploads").paginate(Bucket=BUCKET, Prefix=key):
            for item in page.get("Uploads", []):
                if item["Key"] != key:
                    continue
                generation = hashlib.sha256(item["UploadId"].encode()).hexdigest()
                uploads.append({"generation":generation, "initiated":item["Initiated"].isoformat()})
        return sorted(uploads, key=lambda x:x["generation"])
    live1, live2 = active(), active()
    groups = []
    for (generation, part_size), rows in sorted(records.items()):
        numbers = sorted(n for n, stamp in rows)
        groups.append({"generation":generation,"partBytes":part_size,"checkpoints":len(rows),"highestPart":numbers[-1],
                       "contiguous":numbers == [min((i+1)*4,(entry["size"]+part_size-1)//part_size) for i in range(len(numbers))],
                       "firstRecorded":min(t for n,t in rows),"lastRecorded":max(t for n,t in rows)})
    return {"source":source,"bucket":BUCKET,"snapshot":snapshot,"generations":groups,
            "live":live1,"repeatedLive":live2,"otherObjects":other}

if __name__ == "__main__":
    client = r2_client(Session())
    catalog = load_regional_sources()
    # Previously completed first batches were at most 168 groups / 672 parts.
    minima={"no":56,"us1ja":1200,"us1db":1232,"us1eb":1200,"frhd2154b":1232,"us1ia":1200}
    for source,minimum in minima.items():
        row=investigate(client,catalog[source])
        assert len(row["live"])==1 and row["live"]==row["repeatedLive"]
        assert any(g["generation"]==row["live"][0]["generation"] and g["partBytes"]==134217728
                   and g["contiguous"] and g["highestPart"]>=minimum for g in row["generations"])
