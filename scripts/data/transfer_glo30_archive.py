"""Stream a pinned Mapterhorn archive into R2 and index its TIFF members."""

import argparse
import base64
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import hashlib
import http.client
import json
import math
from pathlib import Path
import re
import sys
import tarfile
import time
import urllib.error
import urllib.request

from r2_release import ReleaseError, r2_credentials


@dataclass(frozen=True)
class Archive:
    name: str
    size: int
    md5: str
    tiff_count: int
    etag: str
    mirror_etag: str | None = None
    use_mirror: bool = True
    sha256: str | None = None
    mirror_first: bool = False

    @property
    def key(self):
        return f"sources/{self.name}/{self.md5}.tar"

    @property
    def index_key(self):
        return f"sources/{self.name}/{self.md5}.index.json"

    @property
    def urls(self):
        primary = ((f"https://download.mapterhorn.com/sources/{self.name}.tar", self.etag),)
        if not self.use_mirror:
            return primary
        mirror = (
            (f"https://s3.us-west-2.amazonaws.com/us-west-2.opendata.source.coop/mapterhorn/mapterhorn/sources/{self.name}.tar",
             self.mirror_etag or self.etag),
        )
        return mirror + primary if self.mirror_first else primary + mirror

    @property
    def md5_metadata(self):
        return base64.b64encode(bytes.fromhex(self.md5)).decode("ascii")

    @property
    def object_metadata(self):
        metadata = {"md5chksum": self.md5_metadata}
        if self.sha256:
            metadata["sha256"] = self.sha256
        return metadata


GLO30 = Archive(
    "glo30", 306_375_178_240, "133453b85b63c4a04538d77956c314d3",
    24_675, '"84e28315fbca4c6ea7a106e15f5088d2-9131"',
)
USGS3DEP13 = Archive(
    "usgs3dep13", 192_578_897_920, "9d267fa871a08ad6127adb51ee9cabc2",
    1_392, '"d8410eee4e4a1dd547033ee6c8bbc607-5740"',
)
ICELAND = Archive(
    "is", 1_701_160_960, "4d80c7f53fc39d9a4a40a192297604f3",
    1, '"77635378437b06a4631bbe634e66ff80-203"',
)
ARCHIVES = {archive.name: archive for archive in (GLO30, USGS3DEP13, ICELAND)}
GERMANY_SOURCES_PATH = Path(__file__).with_name("germany-sources.json")
BUCKET = "elevation-at"
MIB = 1024 * 1024
MAX_INDEX_BYTES = 64 * MIB
TAR_BLOCK = tarfile.BLOCKSIZE
TAR_METADATA = (tarfile.XHDTYPE, tarfile.XGLTYPE, tarfile.SOLARIS_XHDTYPE, tarfile.GNUTYPE_LONGNAME, tarfile.GNUTYPE_LONGLINK)
SOURCE_HEADERS = {
    "User-Agent": "shiftbloom-elevation-cloud-import/1.0",
    "Accept-Encoding": "identity",
}


class TransferError(Exception):
    pass


def germany_sources():
    entries = json.loads(GERMANY_SOURCES_PATH.read_bytes())
    sources = {}
    for entry in entries:
        source = entry["source"]
        if (
            not re.fullmatch(r"de[a-z0-9]+", source) or source in sources
            or type(entry["size"]) is not int or entry["size"] <= 0
            or not re.fullmatch(r"[a-f0-9]{32}", entry["md5"])
            or type(entry["tiffCount"]) is not int or entry["tiffCount"] <= 0
            or not all(re.fullmatch(r'"[a-f0-9]{32}(?:-\d+)?"', entry[field]) for field in ("etag", "mirrorEtag"))
        ):
            raise TransferError(f"Invalid pinned metadata for Mapterhorn source {source}.")
        sources[source] = entry
    return sources


def germany_archive(entry):
    return Archive(entry["source"], entry["size"], entry["md5"], entry["tiffCount"], entry["etag"], entry["mirrorEtag"])


def regional_archive(entry):
    source = entry["source"]
    if entry.get("hold"):
        raise TransferError(f"{source}: {entry['hold']}")
    return Archive(
        source, entry["size"], entry["md5"], entry["tiffCount"], entry["etag"], entry.get("mirrorEtag"),
        "mirrorEtag" in entry, entry.get("sha256"),
    )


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


def read_timed_range(response, data, length, seconds):
    deadline = time.monotonic() + seconds
    while len(data) < length:
        if time.monotonic() >= deadline:
            raise TimeoutError("Pinned archive range stalled.")
        chunk = response.read1(min(MIB, length - len(data)))
        if not chunk:
            raise TransferError("Incomplete pinned archive range.")
        data.extend(chunk)
    if response.read1(1):
        raise TransferError("The pinned range response exceeded the requested length.")


def source_range(archive, start, end):
    length = end - start + 1
    last_error = None
    data = bytearray()
    for attempt in range(6):
        received = len(data)
        next_byte = start + received
        url, etag = archive.urls[attempt % len(archive.urls)]
        request = urllib.request.Request(url, headers={**SOURCE_HEADERS, "If-Match": etag, "Range": f"bytes={next_byte}-{end}"})
        try:
            with urllib.request.urlopen(request, timeout=90) as response:
                if (response.status != 206 or response.geturl() != url
                        or response.headers.get("ETag") != etag
                        or response.headers.get("Content-Range") != f"bytes {next_byte}-{end}/{archive.size}"
                        or response.headers.get("Content-Encoding", "identity").lower() != "identity"):
                    raise TransferError("incorrect range response or snapshot validator")
                # Resume at the first unread byte, including for single-origin snapshots.
                # Each response is tied to the same pinned TAR by its own ETag and range.
                remaining = length - received
                deadline = max(30, remaining / (2 * MIB)) if attempt < 4 else max(90, remaining / (MIB / 2))
                read_timed_range(response, data, length, deadline)
                return bytes(data)
        except (OSError, http.client.HTTPException, TransferError) as error:
            if len(data) == length:
                # The response body did not end correctly. Retry this response's bytes.
                del data[received:]
            last_error = f"HTTP {error.code}" if isinstance(error, urllib.error.HTTPError) else type(error).__name__
            if attempt < 5:
                time.sleep(min(2 ** attempt, 8))
    raise TransferError(f"Mapterhorn range {start}-{end} failed after retries ({last_error}).")


def fetch_upload_part(client, archive, upload_id, number, start, end):
    body = source_range(archive, start, end)
    digest = md5(body)
    result = client.upload_part(
        Bucket=BUCKET, Key=archive.key, UploadId=upload_id, PartNumber=number,
        Body=body, ContentLength=len(body), ContentMD5=base64.b64encode(digest.digest()).decode("ascii"),
    )
    etag = result.get("ETag")
    if etag != f'"{digest.hexdigest()}"':
        raise TransferError(f"R2 part {number} ETag did not match its saved MD5.")
    return body, etag, digest.digest()


def archive_parts(archive, read_part, part_bytes, workers):
    part_count = math.ceil(archive.size / part_bytes)
    ranges = iter(enumerate(range(0, archive.size, part_bytes), start=1))
    full_hash = md5()
    full_sha256 = hashlib.sha256() if archive.sha256 else None
    parts_hash = md5()
    parts = []
    index = TarIndex(archive)
    started = time.monotonic()
    with ThreadPoolExecutor(max_workers=workers) as pool:
        pending = deque()

        def enqueue():
            next_range = next(ranges, None)
            if next_range is not None:
                number, start = next_range
                end = min(start + part_bytes, archive.size) - 1
                pending.append((number, pool.submit(read_part, number, start, end)))

        for _ in range(workers):
            enqueue()
        while pending:
            number, job = pending.popleft()
            body, etag, part_digest = job.result()
            # Retain only the bounded window and hash bytes in original archive order.
            full_hash.update(body)
            if full_sha256 is not None:
                full_sha256.update(body)
            index.feed(body)
            if etag:
                parts_hash.update(part_digest)
                parts.append({"PartNumber": number, "ETag": etag})
            del body, job
            enqueue()
            if number % 10 == 0 or number == part_count:
                completed_mib = min(number * part_bytes, archive.size) / MIB
                speed = completed_mib / max(time.monotonic() - started, 0.001)
                print(f"Verified {number}/{part_count} archive parts ({speed:.1f} MiB/s).", flush=True)

    checksum = full_hash.hexdigest()
    if checksum != archive.md5:
        raise TransferError(f"Mapterhorn {archive.name} MD5 differs from its pin: received {checksum}, expected {archive.md5}.")
    if full_sha256 is not None and full_sha256.hexdigest() != archive.sha256:
        raise TransferError(f"Mapterhorn {archive.name} SHA-256 differs from its verified snapshot.")
    return parts, f'"{parts_hash.hexdigest()}-{part_count}"', index.finish()


def object_head(client, client_error, key):
    try:
        return client.head_object(Bucket=BUCKET, Key=key)
    except client_error as error:
        if error.response.get("ResponseMetadata", {}).get("HTTPStatusCode") == 404:
            return None
        raise


def verify_metadata(archive, head, expected_etag):
    if (head.get("ContentLength") != archive.size or head.get("ETag") != expected_etag
            or any(head.get("Metadata", {}).get(key) != value for key, value in archive.object_metadata.items())):
        raise TransferError("The R2 archive has unexpected length, ETag or checksum metadata.")


def read_existing_part(client, archive, etag, start, end):
    length = end - start + 1
    last_error = None
    for attempt in range(5):
        try:
            existing = client.get_object(Bucket=BUCKET, Key=archive.key, IfMatch=etag, Range=f"bytes={start}-{end}")
            with existing["Body"] as body:
                if (existing.get("ContentRange") != f"bytes {start}-{end}/{archive.size}"
                        or existing.get("ContentLength") != length or existing.get("ETag") != etag):
                    raise TransferError("Unexpected R2 archive range response.")
                data = body.read(length + 1)
            if len(data) != length:
                raise TransferError("Truncated R2 archive range response.")
            return data, None, None
        except Exception as error:
            last_error = type(error).__name__
            if attempt < 4:
                time.sleep(min(2 ** attempt, 8))
    raise TransferError(f"R2 archive range {start}-{end} failed after retries ({last_error}).")


def index_metadata(encoded, archive_etag):
    return {"archiveetag": archive_etag.strip('"'), "sha256": hashlib.sha256(encoded).hexdigest()}


def verify_index(client, archive, head, archive_etag):
    size = head.get("ContentLength")
    if not isinstance(size, int) or not 1 <= size <= MAX_INDEX_BYTES or not head.get("ETag"):
        raise TransferError("An existing R2 TIFF index has unexpected metadata.")
    response = client.get_object(Bucket=BUCKET, Key=archive.index_key, IfMatch=head["ETag"])
    with response["Body"] as body:
        encoded = body.read(size + 1)
    if len(encoded) != size or head.get("Metadata") != index_metadata(encoded, archive_etag):
        raise TransferError("The R2 TIFF index does not match the verified archive snapshot.")
    rows = json.loads(encoded)
    if not isinstance(rows, list) or len(rows) != archive.tiff_count or encoded != encode_index(rows):
        raise TransferError("The R2 TIFF index did not contain the expected compact rows.")
    last_end = 0
    names = set()
    for row in rows:
        if not isinstance(row, list) or len(row) != 3:
            raise TransferError("Invalid row in the R2 TIFF index.")
        name, start, length = row
        if (not isinstance(name, str) or name in names or not name.lower().endswith((".tiff", ".tif"))
                or type(start) is not int or type(length) is not int or length <= 0 or start < last_end
                or start % TAR_BLOCK or start + length > archive.size):
            raise TransferError("Invalid TIFF range in the R2 archive index.")
        last_end = start + length
        names.add(name)
    print(f"Verified {len(rows):,} indexed TIFFs at {BUCKET}/{archive.index_key}.", flush=True)
    return rows


def transfer(client, client_error, archive, part_bytes, workers):
    head = object_head(client, client_error, archive.key)
    if head is None:
        etag, encoded = upload_archive(client, archive, part_bytes, workers)
    else:
        etag = head.get("ETag")
        if not etag:
            raise TransferError("An existing R2 archive has no ETag.")
        verify_metadata(archive, head, etag)
        index_head = object_head(client, client_error, archive.index_key)
        if index_head is not None:
            verify_index(client, archive, index_head, etag)
            return
        print("The archive exists in R2. Reading its ranges to verify and rebuild the missing index.", flush=True)
        _, _, encoded = archive_parts(archive, lambda _, start, end: read_existing_part(client, archive, etag, start, end), part_bytes, workers)

    client.put_object(
        Bucket=BUCKET, Key=archive.index_key, Body=encoded, ContentType="application/json", IfNoneMatch="*",
        ContentMD5=base64.b64encode(md5(encoded).digest()).decode("ascii"), Metadata=index_metadata(encoded, etag),
    )
    verify_index(client, archive, client.head_object(Bucket=BUCKET, Key=archive.index_key), etag)


def upload_archive(client, archive, part_bytes, workers):
    entry = client.create_multipart_upload(
        Bucket=BUCKET, Key=archive.key, ContentType="application/x-tar", Metadata=archive.object_metadata,
    )
    upload_id = entry["UploadId"]
    completed = False
    try:
        read_part = lambda number, start, end: fetch_upload_part(client, archive, upload_id, number, start, end)
        parts, etag, encoded = archive_parts(archive, read_part, part_bytes, workers)
        response = client.complete_multipart_upload(
            Bucket=BUCKET, Key=archive.key, UploadId=upload_id, MultipartUpload={"Parts": parts}, IfNoneMatch="*",
        )
        completed = True
        if response.get("ETag") != etag:
            raise TransferError("R2 returned an unexpected composite ETag after completing the multipart upload.")
        verify_metadata(archive, client.head_object(Bucket=BUCKET, Key=archive.key), etag)
        return etag, encoded
    finally:
        if not completed:
            try:
                client.abort_multipart_upload(Bucket=BUCKET, Key=archive.key, UploadId=upload_id)
            except Exception:
                print("R2 did not confirm aborting this run's multipart upload.", file=sys.stderr, flush=True)


def make_client(workers):
    import boto3
    from botocore.config import Config
    from botocore.exceptions import ClientError

    endpoint, access_key, secret_key = r2_credentials()
    client = boto3.client(
        "s3", endpoint_url=endpoint, region_name="auto",
        aws_access_key_id=access_key, aws_secret_access_key=secret_key,
        config=Config(
            signature_version="s3v4", s3={"addressing_style": "path"},
            max_pool_connections=workers, connect_timeout=20, read_timeout=180,
            retries={"mode": "standard", "total_max_attempts": 6},
            request_checksum_calculation="when_required", response_checksum_validation="when_required",
        ),
    )
    return client, ClientError


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", default="glo30", help="Pinned Mapterhorn source ID")
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--part-mib", type=int, default=128)
    options = parser.parse_args()
    archive = ARCHIVES.get(options.source)
    regional = False
    if not archive:
        from regional_sources import load_regional_sources

        try:
            german = germany_sources().get(options.source)
            regional = german is None
            archive = regional_archive(load_regional_sources()[options.source]) if regional else germany_archive(german)
        except KeyError:
            parser.error(f"Unknown Mapterhorn source {options.source!r}.")
        except (OSError, ValueError, TransferError) as error:
            parser.error(str(error))
    part_bytes = options.part_mib * MIB
    if (not 1 <= options.workers <= 16 or not 5 <= options.part_mib <= 512
            or options.workers * options.part_mib > 2048 or math.ceil(archive.size / part_bytes) > 10_000):
        parser.error("Choose parts up to 512 MiB, at most 10,000 parts, and 1–16 workers within a 2 GiB window.")

    try:
        client, client_error = make_client(options.workers)
        if regional:
            from transfer_regional_batch import GROUP, run_batch

            # Interrupted regional jobs leave usable R2 parts and verified hash/TAR checkpoints.
            run_batch(client, archive, part_bytes, math.ceil(archive.size / (part_bytes * GROUP)),
                      options.workers, initialize=True)
        else:
            transfer(client, client_error, archive, part_bytes, options.workers)
    except (TransferError, ReleaseError) as error:
        print(str(error), file=sys.stderr)
        return 1
    except Exception as error:
        # Never forward an SDK exception that might include request headers or credential material.
        response = getattr(error, "response", None)
        status = response.get("ResponseMetadata", {}).get("HTTPStatusCode") if isinstance(response, dict) else None
        detail = f" HTTP {status}" if isinstance(status, int) else ""
        print(f"R2 archive transfer failed ({type(error).__name__}{detail}).", file=sys.stderr)
        return 1

    print(f"Verified {archive.size:,} bytes in R2 at {BUCKET}/{archive.key}.", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
