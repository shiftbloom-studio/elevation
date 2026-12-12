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
    from transfer_regional_batch import listed_parts, stored_bytes
    from transfer_glo30_archive import regional_archive
    def verify(source):
        entry=catalog[source]
        row=investigate(client,entry)
        archive=regional_archive(entry)
        uploads=[u for page in client.get_paginator("list_multipart_uploads").paginate(Bucket=BUCKET,Prefix=archive.key)
                 for u in page.get("Uploads",[]) if u["Key"]==archive.key]
        assert len(uploads)==1
        part=134217728
        generation=max((g for g in row["generations"] if g["partBytes"]==part and g["contiguous"]),key=lambda g:g["highestPart"])
        inventory=listed_parts(client,archive,uploads[0]["UploadId"],part)
        key=f"transfer-regional-v1/{source}/{entry['md5']}/{generation['generation']}/{part}/"
        previous=None
        high=generation["highestPart"]
        assert high>=52
        numbers=range(4,high+1,4)
        with ThreadPoolExecutor(5) as pool:
            for n,data in zip(numbers,pool.map(lambda n:stored_bytes(client,key+f"{n:05d}.json"),numbers)):
                c=json.loads(data)
                assert previous==c["parent"] and len(c["parts"])==4 and c["tar"]["position"]==n*part
                assert all(inventory[k]==etag for k,etag in enumerate(c["parts"],n-3))
                previous=hashlib.sha256(data).hexdigest()
    with ThreadPoolExecutor(3) as pool:
        list(pool.map(verify,SOURCES))
