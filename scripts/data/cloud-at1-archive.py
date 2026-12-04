"""Transfer the pinned Mapterhorn at1 archive to R2 without storing it on disk."""

import argparse
import base64
from collections import deque
from concurrent.futures import ThreadPoolExecutor
import hashlib
import http.client
import math
from pathlib import Path
import sys
import time
import urllib.error
import urllib.request


# Match the source identity and object key in scripts/data/import_at1.py.
SOURCE_URLS = (
    "https://s3.us-west-2.amazonaws.com/us-west-2.opendata.source.coop/mapterhorn/mapterhorn/sources/at1.tar",
    "https://data.source.coop/mapterhorn/mapterhorn/sources/at1.tar",
)
ARCHIVE_BYTES = 117_623_275_520
ARCHIVE_MD5 = "5fb10eee3b3141d1432617222f2ca42c"
ARCHIVE_ETAG = '"4f9f6246901bfbd44e7ba73cc7099d10-7011"'
BUCKET = "elevation-at"
KEY = f"sources/at1/{ARCHIVE_MD5}.tar"
MIB = 1024 * 1024
SOURCE_HEADERS = {
    "User-Agent": "shiftbloom-elevation-cloud-import/1.0",
    "Accept-Encoding": "identity",
    "If-Match": ARCHIVE_ETAG,
}
MD5_METADATA = base64.b64encode(bytes.fromhex(ARCHIVE_MD5)).decode("ascii")


class TransferError(Exception):
    pass


def md5(data=b""):
    return hashlib.md5(data, usedforsecurity=False)


def source_range(start, end):
    length = end - start + 1
    last_error = None
    for attempt in range(6):
        url = SOURCE_URLS[attempt % len(SOURCE_URLS)]
        request = urllib.request.Request(url, headers={**SOURCE_HEADERS, "Range": f"bytes={start}-{end}"})
        try:
            with urllib.request.urlopen(request, timeout=90) as response:
                if (response.status != 206 or response.geturl() != url
                        or response.headers.get("ETag") != ARCHIVE_ETAG
                        or response.headers.get("Content-Range") != f"bytes {start}-{end}/{ARCHIVE_BYTES}"
                        or response.headers.get("Content-Encoding", "identity").lower() != "identity"):
                    raise TransferError("incorrect range response or snapshot validator")
                body = response.read(length + 1)
                if len(body) != length:
                    raise TransferError("incorrect range length")
                return body
        except (OSError, http.client.HTTPException, TransferError) as error:
            last_error = f"HTTP {error.code}" if isinstance(error, urllib.error.HTTPError) else type(error).__name__
            if attempt < 5:
                time.sleep(min(2 ** attempt, 8))
    raise TransferError(f"Mapterhorn range {start}-{end} failed after retries ({last_error}).")


def fetch_upload_part(client, upload_id, number, start, end):
    body = source_range(start, end)
    digest = md5(body)
    result = client.upload_part(
        Bucket=BUCKET, Key=KEY, UploadId=upload_id, PartNumber=number,
        Body=body, ContentLength=len(body), ContentMD5=base64.b64encode(digest.digest()).decode("ascii"),
    )
    etag = result.get("ETag")
    if etag != f'"{digest.hexdigest()}"':
        raise TransferError(f"R2 part {number} ETag did not match its saved MD5.")
    return body, etag, digest.digest()


def upload_parts(client, upload_id, part_bytes, workers):
    part_count = math.ceil(ARCHIVE_BYTES / part_bytes)
    ranges = iter(enumerate(range(0, ARCHIVE_BYTES, part_bytes), start=1))
    full_hash = md5()
    parts_hash = md5()
    parts = []
    started = time.monotonic()
    with ThreadPoolExecutor(max_workers=workers) as pool:
        pending = deque()

        def enqueue():
            next_range = next(ranges, None)
            if next_range is not None:
                number, start = next_range
                end = min(start + part_bytes, ARCHIVE_BYTES) - 1
                pending.append((number, pool.submit(fetch_upload_part, client, upload_id, number, start, end)))

        for _ in range(workers):
            enqueue()
        while pending:
            number, job = pending.popleft()
            body, etag, part_digest = job.result()
            # Retain only the bounded window and hash bytes in original archive order.
            full_hash.update(body)
            parts_hash.update(part_digest)
            parts.append({"PartNumber": number, "ETag": etag})
            del body, job
            enqueue()
            if number % 10 == 0 or number == part_count:
                completed_mib = min(number * part_bytes, ARCHIVE_BYTES) / MIB
                speed = completed_mib / max(time.monotonic() - started, 0.001)
                print(f"Verified and uploaded {number}/{part_count} parts ({speed:.1f} MiB/s).", flush=True)

    if full_hash.hexdigest() != ARCHIVE_MD5:
        raise TransferError("The complete source does not match the pinned Mapterhorn archive MD5.")
    return parts, f'"{parts_hash.hexdigest()}-{part_count}"'


def existing_archive(client, client_error):
    try:
        return client.head_object(Bucket=BUCKET, Key=KEY)
    except client_error as error:
        if error.response.get("ResponseMetadata", {}).get("HTTPStatusCode") == 404:
            return None
        raise


def verify_metadata(head, expected_etag):
    if (head.get("ContentLength") != ARCHIVE_BYTES or head.get("ETag") != expected_etag
            or head.get("Metadata", {}).get("md5chksum") != MD5_METADATA):
        raise TransferError("The R2 archive has unexpected length, ETag or checksum metadata.")


def verify_existing(client, head):
    etag = head.get("ETag")
    if not etag:
        raise TransferError("An existing R2 archive has no ETag.")
    verify_metadata(head, etag)
    print("The archive already exists. Verifying its bytes from R2 before accepting it.", flush=True)
    existing = client.get_object(Bucket=BUCKET, Key=KEY, IfMatch=etag)
    digest = md5()
    size = 0
    next_report = 10 * 1024 * MIB
    with existing["Body"] as body:
        while data := body.read(MIB):
            size += len(data)
            if size > ARCHIVE_BYTES:
                raise TransferError("The existing R2 archive is larger than expected.")
            digest.update(data)
            if size >= next_report:
                print(f"Verified {size / MIB / 1024:.1f} GiB of the existing R2 archive.", flush=True)
                next_report += 10 * 1024 * MIB
    if size != ARCHIVE_BYTES or digest.hexdigest() != ARCHIVE_MD5:
        raise TransferError("The existing R2 archive bytes do not match the pinned Mapterhorn archive.")


def transfer(client, client_error, part_bytes, workers):
    head = existing_archive(client, client_error)
    if head is not None:
        verify_existing(client, head)
        return

    source_range(0, 0)
    entry = client.create_multipart_upload(
        Bucket=BUCKET, Key=KEY, ContentType="application/x-tar", Metadata={"md5chksum": MD5_METADATA},
    )
    upload_id = entry["UploadId"]
    completed = False
    try:
        parts, etag = upload_parts(client, upload_id, part_bytes, workers)
        response = client.complete_multipart_upload(
            Bucket=BUCKET, Key=KEY, UploadId=upload_id, MultipartUpload={"Parts": parts}, IfNoneMatch="*",
        )
        completed = True
        if response.get("ETag") != etag:
            raise TransferError("R2 returned an unexpected composite ETag after completing the multipart upload.")
        verify_metadata(client.head_object(Bucket=BUCKET, Key=KEY), etag)
    finally:
        if not completed:
            try:
                client.abort_multipart_upload(Bucket=BUCKET, Key=KEY, UploadId=upload_id)
            except Exception:
                print("R2 did not confirm aborting this run's multipart upload.", file=sys.stderr, flush=True)


def make_client(workers):
    import boto3
    from botocore.config import Config
    from botocore.exceptions import ClientError

    sys.path.insert(0, str(Path.cwd() / "scripts" / "data"))
    from r2_release import rclone_environment

    config = rclone_environment()
    client = boto3.client(
        "s3", endpoint_url=config["RCLONE_CONFIG_ELEVATION_ENDPOINT"], region_name="auto",
        aws_access_key_id=config["RCLONE_CONFIG_ELEVATION_ACCESS_KEY_ID"],
        aws_secret_access_key=config["RCLONE_CONFIG_ELEVATION_SECRET_ACCESS_KEY"],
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
    parser.add_argument("--workers", type=int, default=8)
    parser.add_argument("--part-mib", type=int, default=128)
    options = parser.parse_args()
    part_bytes = options.part_mib * MIB
    if (not 1 <= options.workers <= 16 or not 5 <= options.part_mib <= 512
            or options.workers * options.part_mib > 2048 or math.ceil(ARCHIVE_BYTES / part_bytes) > 10_000):
        parser.error("Choose parts up to 512 MiB, at most 10,000 parts, and 1–16 workers within a 2 GiB window.")

    try:
        client, client_error = make_client(options.workers)
        transfer(client, client_error, part_bytes, options.workers)
    except TransferError as error:
        print(str(error), file=sys.stderr)
        return 1
    except Exception as error:
        # Never forward an SDK exception that might include request headers or credential material.
        response = getattr(error, "response", None)
        status = response.get("ResponseMetadata", {}).get("HTTPStatusCode") if isinstance(response, dict) else None
        detail = f" HTTP {status}" if isinstance(status, int) else ""
        print(f"R2 archive transfer failed ({type(error).__name__}{detail}).", file=sys.stderr)
        return 1

    print(f"Verified {ARCHIVE_BYTES:,} bytes in R2 at {BUCKET}/{KEY}.", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
