"""Verify the live official Mapterhorn us1db snapshot without writing R2."""

import argparse
import base64
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import csv
import hashlib
import http.client
import io
import json
from pathlib import Path
import struct
import sys
import tarfile
import time
from types import SimpleNamespace
import urllib.error
import urllib.request
import zlib


PRIMARY = "https://download.mapterhorn.com/sources/us1db.tar"
MIRROR = "https://s3.us-west-2.amazonaws.com/us-west-2.opendata.source.coop/mapterhorn/mapterhorn/sources/us1db.tar"
VERSION_ID = "sOprr.tw9ZxT5ey4Er7NHdVQRN.XaUnh"
VERSION_URL = f"{MIRROR}?versionId={VERSION_ID}"
ETAG = '"8a74353292efc084edbf34e102edc308-6750"'
COMPOSITE_CRC32 = "MIAPAA==-6750"
ARCHIVE_SIZE = 452_936_294_400
PARTS = 6_750
MIB = 1024 * 1024
PART_BYTES = 64 * MIB
MAX_INDEX_BYTES = 64 * MIB
TAR_BLOCK = tarfile.BLOCKSIZE
TAR_METADATA = (tarfile.XHDTYPE, tarfile.XGLTYPE, tarfile.SOLARIS_XHDTYPE, tarfile.GNUTYPE_LONGNAME, tarfile.GNUTYPE_LONGLINK)
HEADERS = {"User-Agent": "shiftbloom-elevation-us1db-audit/1.0", "Accept-Encoding": "identity", "If-Match": ETAG}
CHECKSUM_MODE = {"x-amz-checksum-mode": "ENABLED"}


class TransferError(Exception):
    pass


# The same strict byte-stream TAR parser used by the elevation importer.
def pax_fields(data):
    fields = {}
    offset = 0
    while offset < len(data):
        separator = data.find(b" ", offset)
        length = data[offset:separator]
        if separator == -1 or not length.isdigit() or len(length) > 7:
            raise TransferError("Invalid PAX record length in the Mapterhorn archive.")
        end = offset + int(length)
        if not separator + 1 < end <= len(data) or data[end - 1] != 10:
            raise TransferError("Invalid PAX record body in the Mapterhorn archive.")
        key, equals, value = data[separator + 1:end - 1].partition(b"=")
        if not key or not equals:
            raise TransferError("Invalid PAX field in the Mapterhorn archive.")
        fields[key] = value
        offset = end
    return fields


class TarIndex:
    def __init__(self, archive):
        self.archive = archive
        self.position = 0
        self.pending = bytearray()
        self.skip = 0
        self.metadata = None
        self.end_blocks = 0
        self.global_fields = {}
        self.local_fields = {}
        self.long_name = None
        self.names = set()
        self.rows = []

    def read_header(self, raw):
        if raw == bytes(TAR_BLOCK):
            self.end_blocks += 1
            return
        if self.end_blocks:
            raise TransferError("Unexpected TAR entry after the Mapterhorn archive's zero blocks.")
        try:
            entry = tarfile.TarInfo.frombuf(raw, "utf-8", "surrogateescape")
        except tarfile.HeaderError as error:
            raise TransferError(f"Invalid Mapterhorn TAR header at offset {self.position - TAR_BLOCK}.") from error
        if entry.size < 0:
            raise TransferError("Negative TAR member size in the Mapterhorn archive.")
        if entry.type in TAR_METADATA:
            if not 0 < entry.size <= MIB:
                raise TransferError("Unexpected TAR metadata length in the Mapterhorn archive.")
            self.metadata = (entry.type, entry.size)
            return
        fields = {**self.global_fields, **self.local_fields}
        self.local_fields.clear()
        name = self.long_name or entry.name
        self.long_name = None
        if b"path" in fields:
            name = fields[b"path"].decode("utf-8", "surrogateescape")
        if b"size" in fields:
            size = fields[b"size"]
            if not size.isdigit() or len(size) > 15:
                raise TransferError("Invalid PAX member size in the Mapterhorn archive.")
            entry.size = int(size)
        if entry.type == tarfile.GNUTYPE_SPARSE or any(key.startswith(b"GNU.sparse") for key in fields):
            raise TransferError("Unexpected sparse member in the Mapterhorn archive.")
        if entry.isreg() and name.lower().endswith((".tiff", ".tif")):
            if entry.size <= 0 or name in self.names:
                raise TransferError("Empty or duplicate TIFF in the Mapterhorn archive.")
            self.names.add(name)
            self.rows.append([name, self.position, entry.size])
        self.skip = entry.size + (-entry.size % TAR_BLOCK)

    def read_metadata(self, raw):
        kind, size = self.metadata
        self.metadata = None
        self.skip = -size % TAR_BLOCK
        if kind == tarfile.GNUTYPE_LONGNAME:
            self.long_name = raw.rstrip(b"\0").decode("utf-8", "surrogateescape")
        elif kind == tarfile.XGLTYPE:
            for key, value in pax_fields(raw).items():
                if value:
                    self.global_fields[key] = value
                else:
                    self.global_fields.pop(key, None)
        elif kind != tarfile.GNUTYPE_LONGLINK:
            self.local_fields.update(pax_fields(raw))

    def feed(self, chunk):
        data = memoryview(chunk)
        consumed = 0
        while consumed < len(data):
            if self.end_blocks == 2:
                if any(data[consumed:]):
                    raise TransferError("Unexpected bytes after the Mapterhorn TAR end.")
                self.position += len(data) - consumed
                return
            if self.skip:
                length = min(self.skip, len(data) - consumed)
                self.skip -= length
            else:
                target = self.metadata[1] if self.metadata else TAR_BLOCK
                length = min(target - len(self.pending), len(data) - consumed)
                self.pending.extend(data[consumed:consumed + length])
            self.position += length
            consumed += length
            if not self.skip and self.pending and len(self.pending) == (self.metadata[1] if self.metadata else TAR_BLOCK):
                raw = bytes(self.pending)
                self.pending.clear()
                if self.metadata:
                    self.read_metadata(raw)
                else:
                    self.read_header(raw)

    def finish(self):
        if self.position != self.archive.size or self.end_blocks != 2 or len(self.rows) != self.archive.tiff_count:
            raise TransferError("The Mapterhorn archive has an incomplete TAR index.")
        return encode_index(self.rows)


def encode_index(rows):
    encoded = json.dumps(rows, separators=(",", ":")).encode("ascii")
    if not 1 <= len(encoded) <= MAX_INDEX_BYTES:
        raise TransferError("The Mapterhorn TIFF index has an unexpected size.")
    return encoded


def md5(data=b""):
    return hashlib.md5(data, usedforsecurity=False)


def crc32_header(value):
    return base64.b64encode(struct.pack(">I", value)).decode("ascii")


def require_snapshot(response, url, status, size):
    if (
        response.status != status or response.geturl() != url
        or response.headers.get("ETag") != ETAG or response.headers.get("Content-Length") != str(size)
        or response.headers.get("Content-Encoding", "identity").lower() != "identity"
        or (url.startswith(VERSION_URL) and response.headers.get("x-amz-version-id") != VERSION_ID)
    ):
        raise TransferError(f"Snapshot validators or byte length changed for {url}.")


def require_head():
    request = urllib.request.Request(VERSION_URL, method="HEAD", headers={**HEADERS, **CHECKSUM_MODE})
    with urllib.request.urlopen(request, timeout=20) as response:
        require_snapshot(response, VERSION_URL, 200, ARCHIVE_SIZE)
        if (response.headers.get("x-amz-checksum-type") != "COMPOSITE"
                or response.headers.get("x-amz-checksum-crc32") != COMPOSITE_CRC32):
            raise TransferError("S3 no longer advertises the expected composite CRC32.")
    request = urllib.request.Request(PRIMARY, method="HEAD", headers=HEADERS)
    with urllib.request.urlopen(request, timeout=20) as response:
        require_snapshot(response, PRIMARY, 200, ARCHIVE_SIZE)


def fetch_part(number):
    start = (number - 1) * PART_BYTES
    end = min(start + PART_BYTES, ARCHIVE_SIZE) - 1
    size = end - start + 1
    url = f"{VERSION_URL}&partNumber={number}"
    request = urllib.request.Request(url, headers={**HEADERS, **CHECKSUM_MODE})
    for attempt in range(6):
        try:
            with urllib.request.urlopen(request, timeout=45) as response:
                require_snapshot(response, url, 206, size)
                if (
                    response.headers.get("Content-Range") != f"bytes {start}-{end}/{ARCHIVE_SIZE}"
                    or response.headers.get("x-amz-mp-parts-count") != str(PARTS)
                    or response.headers.get("x-amz-checksum-type") != "COMPOSITE"
                ):
                    raise TransferError(f"Unexpected source range or upload metadata for part {number}.")
                crc = response.headers.get("x-amz-checksum-crc32")
                data = response.read(size + 1)
            if len(data) != size:
                raise TransferError(f"Incomplete S3 range for part {number}.")
            computed_crc = zlib.crc32(data)
            if crc != crc32_header(computed_crc):
                raise TransferError(f"The part {number} bytes do not match the advertised CRC32.")
            return data, md5(data).digest(), computed_crc
        except (OSError, http.client.HTTPException, TransferError) as error:
            if attempt == 5 or isinstance(error, urllib.error.HTTPError) and error.code in (403, 404, 412):
                raise TransferError(f"Part {number} failed: {error}") from None
            time.sleep(min(2 ** attempt, 8))


def indexed_names(first_part):
    with tarfile.open(fileobj=io.BytesIO(first_part), mode="r:") as source:
        for member in source:
            if member.name == "bounds.csv" and member.isreg():
                if not 0 < member.size <= PART_BYTES or member.offset_data + member.size > len(first_part):
                    raise TransferError("The source TIFF bounds inventory is outside the initial part.")
                with source.extractfile(member) as unpacked:
                    rows = csv.DictReader(io.TextIOWrapper(unpacked, encoding="utf-8-sig", newline=""))
                    names = [f"files/{row['filename']}" for row in rows]
                if not names or len(set(names)) != len(names):
                    raise TransferError("The source TIFF bounds inventory is empty or non-unique.")
                return set(names)
    raise TransferError("The snapshot does not contain its embedded bounds.csv.")


def verify(workers):
    require_head()
    started = time.monotonic()
    whole_md5 = md5()
    whole_sha256 = hashlib.sha256()
    multipart_md5 = md5()
    composite_crc = 0
    byte_count = 0
    remaining = iter(range(1, PARTS + 1))
    with ThreadPoolExecutor(max_workers=workers) as executor:
        pending = deque((number, executor.submit(fetch_part, number)) for number in (next(remaining) for _ in range(workers)))
        while pending:
            number, job = pending.popleft()
            data, digest, part_crc = job.result()
            if number == 1:
                names = indexed_names(data)
                index = TarIndex(SimpleNamespace(size=ARCHIVE_SIZE, tiff_count=len(names)))
            whole_md5.update(data)
            whole_sha256.update(data)
            multipart_md5.update(digest)
            composite_crc = zlib.crc32(struct.pack(">I", part_crc), composite_crc)
            index.feed(data)
            byte_count += len(data)
            del data, job
            if (next_number := next(remaining, None)) is not None:
                pending.append((next_number, executor.submit(fetch_part, next_number)))
            if number % 60 == 0 or number == PARTS:
                ratio = byte_count / MIB / max(time.monotonic() - started, 0.001)
                print(f"Verified original S3 part {number:,}/{PARTS:,}, {byte_count / 1e9:.2f} GB at {ratio:.1f} MiB/s", flush=True)
    checked_etag = f'"{multipart_md5.hexdigest()}-{PARTS}"'
    checked_crc = f"{crc32_header(composite_crc)}-{PARTS}"
    if byte_count != ARCHIVE_SIZE or checked_etag != ETAG or checked_crc != COMPOSITE_CRC32:
        raise TransferError(f"Computed S3 snapshot check failed: bytes {byte_count}, ETag {checked_etag}, CRC32 {checked_crc}.")
    index_bytes = index.finish()
    if index.names != names:
        raise TransferError("TAR TIFF identities differ from the embedded bounds.csv.")
    require_head()
    return {
        "source": "us1db", "size": byte_count, "md5": whole_md5.hexdigest(), "sha256": whole_sha256.hexdigest(),
        "etag": checked_etag, "mirrorEtag": checked_etag, "s3VersionId": VERSION_ID, "s3OriginalParts": PARTS,
        "s3CompositeCrc32": checked_crc, "tiffCount": len(index.rows), "tiffIndexSha256": hashlib.sha256(index_bytes).hexdigest(),
        "primary": PRIMARY, "versionedMirror": VERSION_URL,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--workers", type=int, default=12, choices=range(1, 17))
    parser.add_argument("--probe", action="store_true", help="Verify only the first and final S3 part")
    parser.add_argument("--output", type=Path, help="Write the full snapshot report as JSON")
    args = parser.parse_args()
    try:
        if args.probe:
            require_head()
            first, _, first_crc = fetch_part(1)
            last, _, last_crc = fetch_part(PARTS)
            print(f"Probe verified {len(first):,}-byte first part and {len(last):,}-byte final part, checksums {crc32_header(first_crc)} and {crc32_header(last_crc)}. The embedded TIFF inventory has {len(indexed_names(first)):,} names.")
        else:
            result = json.dumps(verify(args.workers), indent=2, ensure_ascii=True) + "\n"
            if args.output is not None:
                args.output.write_text(result, encoding="utf-8")
            sys.stdout.write(result)
    except (OSError, http.client.HTTPException, tarfile.TarError, TransferError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
