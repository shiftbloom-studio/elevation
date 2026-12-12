"""Resume a pinned regional TAR in bounded, crash-recoverable Cloudflare R2 batches."""

import argparse
import base64
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace
from datetime import datetime, timedelta, timezone
import ctypes as C
from ctypes.util import find_library
import hashlib
import json
import math
import re
import sys
import uuid

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session

from r2_objects import put_immutable, r2_client, read_remote
from r2_release import ReleaseError
from regional_sources import load_regional_sources
from transfer_glo30_archive import (
    BUCKET, MAX_INDEX_BYTES, MIB, TAR_BLOCK, TarIndex, TransferError, archive_parts, index_metadata,
    md5, read_existing_part, regional_archive, source_range, verify_index, verify_metadata,
)


# Persist the chaining words only at compression-block boundaries. OpenSSL's public
# MD5_CTX and SHA256_CTX layouts contain unsigned 32-bit words and no pointers.
class MD5Context(C.Structure):
    _fields_ = [("h", C.c_uint32 * 4), ("Nl", C.c_uint32), ("Nh", C.c_uint32),
                ("data", C.c_uint32 * 16), ("num", C.c_uint32)]


class SHA256Context(C.Structure):
    _fields_ = [("h", C.c_uint32 * 8), ("Nl", C.c_uint32), ("Nh", C.c_uint32),
                ("data", C.c_uint32 * 16), ("num", C.c_uint32), ("md_len", C.c_uint32)]


class StreamHash:
    def __init__(self, library, name, position=0, words=None):
        self.name = name
        self.context = (MD5Context if name == "MD5" else SHA256Context)()
        self.init = getattr(library, name + "_Init")
        self.add = getattr(library, name + "_Update")
        self.final = getattr(library, name + "_Final")
        self.init.argtypes = [C.c_void_p]
        self.add.argtypes = [C.c_void_p, C.c_void_p, C.c_size_t]
        self.final.argtypes = [C.c_void_p, C.c_void_p]
        if self.init(C.byref(self.context)) != 1:
            raise TransferError(f"{name} initialization failed.")
        if words is not None:
            if (position % 64 or len(words) != len(self.context.h)
                    or any(type(word) != int or not 0 <= word < 2**32 for word in words)):
                raise TransferError(f"Invalid {name} checkpoint.")
            self.context.h[:] = words
            self.context.Nl = (position * 8) & 0xFFFFFFFF
            self.context.Nh = position >> 29

    def update(self, data):
        if self.add(C.byref(self.context), data, len(data)) != 1:
            raise TransferError(f"{self.name} update failed.")

    def checkpoint(self, position):
        if self.context.num or (self.context.Nh << 32 | self.context.Nl) != position * 8:
            raise TransferError(f"Invalid {self.name} checkpoint boundary.")
        return list(self.context.h)

    def hexdigest(self):
        result = C.create_string_buffer(4 * len(self.context.h))
        # Finalize a copy so a verified checkpoint remains reusable.
        duplicate = type(self.context).from_buffer_copy(self.context)
        if self.final(result, C.byref(duplicate)) != 1:
            raise TransferError(f"{self.name} finalization failed.")
        return result.raw.hex()


def checked_crypto():
    library = C.CDLL(None)
    if not hasattr(library, "MD5_Init"):
        location = find_library("crypto")
        if not location:
            raise TransferError("A system OpenSSL libcrypto with MD5 and SHA-256 support is required.")
        library = C.CDLL(location)
    for name in ("MD5", "SHA256"):
        data = bytes(range(192))
        initial = StreamHash(library, name)
        initial.update(data[:128])
        resumed = StreamHash(library, name, 128, initial.checkpoint(128))
        resumed.update(data[128:])
        if resumed.hexdigest() != hashlib.new(name.lower(), data).hexdigest():
            raise TransferError("OpenSSL checkpoint ABI self-test failed.")
    return library


def encode(data):
    return json.dumps(data, ensure_ascii=True, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("ascii")


def immutable(client, key, data, metadata=None):
    put_immutable(client, key, data, len(data), md5(data).digest(), "application/json", metadata=metadata)


def stored_bytes(client, key, limit=MAX_INDEX_BYTES):
    response = read_remote(client.get_object, key)
    if response is None:
        return None
    with closing(response["Body"]) as body:
        if not 0 < response["ContentLength"] <= limit:
            raise TransferError(f"Invalid checkpoint length at {key}.")
        data = body.read(response["ContentLength"] + 1)
    if len(data) != response["ContentLength"] or response["ETag"] != f'"{md5(data).hexdigest()}"':
        raise TransferError(f"Checkpoint integrity check failed at {key}.")
    return data


def tar_state(index):
    fields = lambda mapping: {key.hex(): value.hex() for key, value in mapping.items()}
    return {
        "position": index.position, "pending": index.pending.hex(), "skip": index.skip,
        "metadata": [index.metadata[0].hex(), index.metadata[1]] if index.metadata else None,
        "endBlocks": index.end_blocks, "global": fields(index.global_fields), "local": fields(index.local_fields),
        "longName": index.long_name,
    }


def restore_tar(archive, state):
    index = TarIndex(archive)
    if state is None:
        return index
    fields = lambda mapping: {bytes.fromhex(k): bytes.fromhex(v) for k, v in mapping.items()}
    index.position = state["position"]
    index.pending = bytearray.fromhex(state["pending"])
    index.skip = state["skip"]
    index.metadata = (bytes.fromhex(state["metadata"][0]), state["metadata"][1]) if state["metadata"] else None
    index.end_blocks = state["endBlocks"]
    index.global_fields = fields(state["global"])
    index.local_fields = fields(state["local"])
    index.long_name = state["longName"]
    return index


def multipart(client, archive, initialize, start_key):
    def sessions():
        pages = client.get_paginator("list_multipart_uploads").paginate(Bucket=BUCKET, Prefix=archive.key)
        return [u["UploadId"] for page in pages for u in page.get("Uploads", []) if u["Key"] == archive.key]

    live = sessions()
    if not live and initialize:
        # Fence initialization retries, including a lost CreateMultipartUpload response.
        # R2's modification time also lets a later run reclaim a crashed initializer.
        claim = uuid.uuid4().hex.encode("ascii")
        existing = read_remote(client.head_object, start_key)
        if existing is None:
            condition = {"IfNoneMatch": "*"}
        elif datetime.now(timezone.utc) - existing["LastModified"] > timedelta(minutes=10):
            condition = {"IfMatch": existing["ETag"]}
        else:
            condition = None
        if condition is not None:
            try:
                client.put_object(Bucket=BUCKET, Key=start_key, Body=claim, **condition)
            except ClientError as error:
                if error.response["ResponseMetadata"]["HTTPStatusCode"] not in (409, 412):
                    raise
            else:
                live = sessions()
                if not live and read_remote(client.head_object, archive.key) is None:
                    result = client.create_multipart_upload(
                        Bucket=BUCKET, Key=archive.key, ContentType="application/x-tar", Metadata=archive.object_metadata)
                    live = [result["UploadId"]]
        if not live:
            live = sessions()
    if len(live) != 1:
        raise TransferError(f"{archive.name}: expected one live multipart upload; found {len(live)}.")
    return live[0]


def listed_parts(client, archive, upload_id, part_bytes):
    count = math.ceil(archive.size / part_bytes)
    inventory = {}
    pages = client.get_paginator("list_parts").paginate(Bucket=BUCKET, Key=archive.key, UploadId=upload_id)
    for page in pages:
        for part in page.get("Parts", []):
            number, size, etag = part["PartNumber"], part["Size"], part["ETag"]
            if (not 1 <= number <= count or number in inventory
                    or size != min(part_bytes, archive.size - (number - 1) * part_bytes)
                    or not re.fullmatch(r'"[0-9a-f]{32}"', etag)):
                raise TransferError(f"{archive.name}: multipart part {number} differs from the expected layout.")
            inventory[number] = etag
    return inventory


# Four parts per immutable receipt. Different batch limits/concurrency on retry
# produce the same keys, receipts, hashes and TIFF indexes.
GROUP = 4


def checkpoint_root(client, prefix, generation, part_bytes, count, inventory):
    # A receipt describes pinned source bytes. An upload identifier is only a
    # handle for the current S3 request. Discover earlier handles for this pin.
    prefix += "/"
    pattern = re.compile(rf"([0-9a-f]{{64}})/{part_bytes}/(.+)")
    pages = client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=prefix)
    receipts = {}
    for page in pages:
        for item in page.get("Contents", []):
            match = pattern.fullmatch(item["Key"][len(prefix):])
            if match:
                number = re.fullmatch(r"(\d{5})\.json", match[2])
                if number is None:
                    raise TransferError("Unexpected multipart checkpoint name.")
                receipts.setdefault(match[1], []).append(int(number[1]))
    first_missing = next((n for n in range(1, count + 1) if n not in inventory), count + 1)
    selected, last = generation, 0
    for candidate, numbers in sorted(receipts.items()):
        numbers.sort()
        if numbers != [min(count, i * GROUP) for i in range(1, len(numbers) + 1)] or len(set(numbers)) != len(numbers):
            raise TransferError("Multipart checkpoint sequence is not contiguous.")
        usable = max((n for n in numbers if n < first_missing), default=0)
        if usable > last or (usable == last and candidate == generation):
            selected, last = candidate, usable
    return f"{prefix}{selected}/{part_bytes}/", last


def verified_receipts(client, archive, root, through_part, inventory, workers):
    def read(first):
        end = min(through_part, first + GROUP - 1)
        data = stored_bytes(client, f"{root}{end:05d}.json")
        if data is None:
            raise TransferError("Missing multipart checkpoint.")
        return data

    starts = range(1, through_part + 1, GROUP)
    previous = None
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for first, data in zip(starts, pool.map(read, starts)):
            row = json.loads(data)
            end = min(through_part, first + GROUP - 1)
            if row["parent"] != previous or len(row["parts"]) != end - first + 1:
                raise TransferError("Multipart checkpoint chain verification failed.")
            for number, etag in enumerate(row["parts"], first):
                if inventory.get(number) != etag:
                    raise TransferError(f"{archive.name}: R2 part {number} changed before completion.")
            previous = hashlib.sha256(data).hexdigest()
            yield row, previous


def read_part(client, archive, upload_id, number, part_bytes, previous_etag):
    start = (number - 1) * part_bytes
    data = source_range(archive, start, min(start + part_bytes, archive.size) - 1)
    digest = md5(data)
    expected = f'"{digest.hexdigest()}"'
    if previous_etag is None:
        response = client.upload_part(
            Bucket=BUCKET, Key=archive.key, UploadId=upload_id, PartNumber=number, Body=data,
            ContentLength=len(data), ContentMD5=base64.b64encode(digest.digest()).decode("ascii"),
        )
        actual = response.get("ETag")
    else:
        actual = previous_etag
    if actual != expected:
        raise TransferError(f"{archive.name}: pinned source digest differs from R2 part {number}.")
    return data, expected


def finish_index(client, archive, archive_head, prefix, part_bytes, workers):
    etag = archive_head["ETag"]
    verify_metadata(archive, archive_head, etag)
    index_head = read_remote(client.head_object, archive.index_key)
    if index_head is None:
        version = etag.strip('"')
        ready = stored_bytes(client, f"{prefix}/verified-index-{version}.json")
        if ready is None:
            # Older archives can predate resumable transfers. Rebuild from the complete R2 object.
            def read_range(_, start, end):
                return read_existing_part(client, archive, etag, start, end)

            _, _, ready = archive_parts(archive, read_range, part_bytes, workers)
        immutable(client, archive.index_key, ready, index_metadata(ready, etag))
        index_head = client.head_object(Bucket=BUCKET, Key=archive.index_key)
    verify_index(client, archive, index_head, etag)


def verify_and_complete(client, archive, upload_id, part_bytes, root, prefix, count, context, index, workers):
    checksum, sha256 = (instance.hexdigest() for instance in context)
    if checksum != archive.md5 or (archive.sha256 and sha256 != archive.sha256):
        raise TransferError(f"{archive.name}: pinned whole-file checksum mismatch.")
    inventory = listed_parts(client, archive, upload_id, part_bytes)
    parts = []
    composite = md5()
    index.rows = []
    for row, _ in verified_receipts(client, archive, root, count, inventory, workers):
        index.rows.extend(row["rows"])
        for etag in row["parts"]:
            parts.append({"PartNumber": len(parts) + 1, "ETag": etag})
            composite.update(bytes.fromhex(etag.strip('"')))
    if len(inventory) != count or len({row[0] for row in index.rows}) != len(index.rows):
        raise TransferError("Unexpected extra multipart part or duplicate TIFF in final archive.")
    data = index.finish()
    expected = f'"{composite.hexdigest()}-{count}"'
    version = expected.strip('"')
    immutable(client, f"{prefix}/verified-index-{version}.json", data, index_metadata(data, expected))
    try:
        result = client.complete_multipart_upload(
            Bucket=BUCKET, Key=archive.key, UploadId=upload_id, IfNoneMatch="*", MultipartUpload={"Parts": parts})
        if result.get("ETag") != expected:
            raise TransferError("R2 completion returned a different multipart ETag.")
    except ClientError as error:
        if error.response["ResponseMetadata"]["HTTPStatusCode"] not in (404, 409, 412):
            raise
    head = client.head_object(Bucket=BUCKET, Key=archive.key)
    verify_metadata(archive, head, expected)
    finish_index(client, archive, head, prefix, part_bytes, workers)
    print(f"{archive.name}: verified all {archive.size} bytes, MD5 {checksum}, SHA-256 {sha256}, and {len(index.rows)} TIFFs.")


def run_batch(client, archive, part_bytes, groups, workers, initialize=False, *, minimum_start_group=0, through_group=None):
    if (archive.size % TAR_BLOCK or part_bytes <= 0 or part_bytes % TAR_BLOCK or groups < 1 or minimum_start_group < 0
            or through_group is not None and (through_group < 1 or through_group < minimum_start_group)
            or not 1 <= workers <= 16
            or not 1 <= math.ceil(archive.size / part_bytes) <= 10_000):
        raise TransferError("Invalid archive or multipart batch layout.")
    prefix = f"transfer-regional-v1/{archive.name}/{archive.md5}"
    head = read_remote(client.head_object, archive.key)
    if head is not None:
        finish_index(client, archive, head, prefix, part_bytes, workers)
        return True
    library = checked_crypto()
    upload_id = multipart(client, archive, initialize, f"{prefix}/initialization")
    generation = hashlib.sha256(upload_id.encode("utf-8")).hexdigest()
    count = math.ceil(archive.size / part_bytes)
    inventory = listed_parts(client, archive, upload_id, part_bytes)
    root, last = checkpoint_root(client, prefix, generation, part_bytes, count, inventory)
    expected_part = min(count, minimum_start_group * GROUP)
    if last < expected_part:
        raise TransferError(f"{archive.name}: R2 is at part {last}, behind the required starting part {expected_part}.")
    state, previous = {}, None
    # Verify the full saved prefix against this upload, retaining only its last hash and TAR state.
    for state, previous in verified_receipts(client, archive, root, last, inventory, workers):
        pass
    print(f"{archive.name}: resuming at verified part {last}/{count}.", flush=True)
    position = min(archive.size, last * part_bytes)
    index = restore_tar(archive, state.get("tar"))
    if index.position != position:
        raise TransferError("TAR checkpoint offset differs from the multipart position.")
    streams = [StreamHash(library, name, position, state.get(name)) for name in ("MD5", "SHA256")]
    target = min(count, through_group * GROUP) if through_group is not None else count
    stop = max(last, min(target, last + groups * GROUP))
    def transfer(number):
        return read_part(client, archive, upload_id, number, part_bytes, inventory.get(number))

    etags = []
    with ThreadPoolExecutor(max_workers=workers) as pool:
        pending = deque(pool.submit(transfer, n) for n in range(last + 1, min(last + workers, stop) + 1))
        for number in range(last + 1, stop + 1):
            body, etag = pending.popleft().result()
            if number + workers <= stop:
                pending.append(pool.submit(transfer, number + workers))
            for stream in streams:
                stream.update(body)
            index.feed(body)
            etags.append(etag)
            del body
            if number % GROUP and number != count:
                continue
            state = {"tar": tar_state(index), "parts": etags, "rows": index.rows, "parent": previous,
                     **{stream.name: stream.checkpoint(index.position) for stream in streams}}
            data = encode(state)
            immutable(client, f"{root}{number:05d}.json", data)
            previous = hashlib.sha256(data).hexdigest()
            index.rows = []
            index.names.clear()
            etags = []
            print(f"{archive.name}: checkpoint {number}/{count} at {index.position} bytes.", flush=True)
    if stop == count:
        verify_and_complete(client, archive, upload_id, part_bytes, root, prefix, count, streams, index, workers)
        return True
    if through_group is not None and stop < target:
        raise TransferError(f"{archive.name}: saved part {stop}/{count}, short of the required absolute part {target}.")
    return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True)
    parser.add_argument("--part-mib", type=int, default=128)
    parser.add_argument("--groups", type=int, default=16, help="Four multipart parts per group.")
    parser.add_argument("--minimum-start-group", type=int, default=0,
                        help="Require a durable R2 checkpoint covering this many four-part groups before reading.")
    parser.add_argument("--through-group", type=int, help="Require this absolute checkpoint and skip already covered groups.")
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--initialize", action="store_true", help="Create a new upload only when no live upload exists.")
    parser.add_argument("--require-complete", action="store_true", help="Require a verified archive and TIFF index after the batch.")
    parser.add_argument("--mirror-first", action="store_true", help="Prefer the verified Source Cooperative mirror")
    args = parser.parse_args()
    if (not 5 <= args.part_mib <= 512 or not 1 <= args.groups <= 2500 or not 1 <= args.workers <= 16
            or args.workers * args.part_mib > 2048):
        parser.error("Choose 5–512 MiB parts, 1–2500 groups and 1–16 workers within a 2 GiB window.")
    try:
        archive = regional_archive(load_regional_sources()[args.source])
        if args.mirror_first:
            if not archive.use_mirror:
                raise TransferError(f"{archive.name}: no matching mirror is pinned.")
            archive = replace(archive, mirror_first=True)
        complete = run_batch(r2_client(Session()), archive, args.part_mib * MIB, args.groups, args.workers, args.initialize,
                             minimum_start_group=args.minimum_start_group, through_group=args.through_group)
        if args.require_complete and not complete:
            raise TransferError(f"{archive.name}: further batches are required for completion.")
        print(f"{archive.name}: {'complete' if complete else 'more batches required'}.", flush=True)
    except (KeyError, ValueError, TransferError, ReleaseError) as error:
        parser.exit(1, f"Transfer stopped: {error}\n")
    except (OSError, BotoCoreError, ClientError) as error:
        parser.exit(1, f"R2 transfer stopped: {type(error).__name__}.\n")


if __name__ == "__main__":
    main()
