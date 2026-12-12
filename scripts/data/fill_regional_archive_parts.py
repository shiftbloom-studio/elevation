"""Fill missing ranges of one in-progress regional archive before full-stream verification."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import math

from botocore.session import Session

from packed_raster import r2_client, read_remote
from regional_sources import load_regional_sources, selected_sources
from transfer_glo30_archive import BUCKET, MIB, TransferError, fetch_upload_part, regional_archive, verify_metadata


def fill(client, archive, first, last, workers):
    part_size = 128 * MIB
    count = math.ceil(archive.size / part_size)
    if not 1 <= first <= last <= count:
        raise ValueError(f"Select part numbers from 1 to {count}.")
    complete = read_remote(client.head_object, archive.key)
    if complete is not None:
        verify_metadata(archive, complete, complete["ETag"])
        print(f"{archive.name}: complete archive present.")
        return
    uploads = [row for page in client.get_paginator("list_multipart_uploads").paginate(
        Bucket=BUCKET, Prefix=archive.key) for row in page.get("Uploads", []) if row["Key"] == archive.key]
    if len(uploads) != 1:
        raise TransferError(f"{archive.name}: expected exactly one existing multipart upload, found {len(uploads)}.")
    upload_id = uploads[0]["UploadId"]
    present = set()
    for page in client.get_paginator("list_parts").paginate(Bucket=BUCKET, Key=archive.key, UploadId=upload_id):
        for part in page.get("Parts", []):
            number = part["PartNumber"]
            if not 1 <= number <= count or part["Size"] != min(part_size, archive.size - (number - 1) * part_size):
                raise TransferError(f"{archive.name}: the existing upload uses a different part layout.")
            present.add(number)
    missing = [n for n in range(first, last + 1) if n not in present]
    print(f"{archive.name}: {len(present)}/{count} existing, filling {len(missing)} parts in {first}..{last}.", flush=True)

    def transfer(number):
        start = (number - 1) * part_size
        fetch_upload_part(client, archive, upload_id, number, start, min(start + part_size, archive.size) - 1)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        for index, _ in enumerate(pool.map(transfer, missing), 1):
            if index % 20 == 0:
                print(f"{archive.name}: verified {index}/{len(missing)} new parts.", flush=True)
    print(f"{archive.name}: filled requested interval; full archive validation is separate.", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source")
    parser.add_argument("first", type=int)
    parser.add_argument("last", type=int)
    args = parser.parse_args()
    entries = load_regional_sources()
    source, = selected_sources(args.source, entries)
    fill(r2_client(Session()), regional_archive(entries[source]), args.first, args.last, 6)
