"""Write native geographic rasters as range-readable degree objects in R2."""

import base64
from contextlib import closing
import hashlib
import json
import math
import shutil
import struct
import time
import zlib

from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
import numpy as np
from rasterio.windows import Window

from r2_release import MANIFEST_MAX_BYTES, ReleaseError, r2_credentials
from transfer_glo30_archive import BUCKET


FORMAT = "g30a"
TILE_SIZE = 256
TILE_BYTES = TILE_SIZE * TILE_SIZE * 4
MAX_BLOCK_BYTES = TILE_BYTES + 1024
FIXED_HEADER = struct.Struct("<4sHH4dII")
CLIENT_CONFIG = Config(
    connect_timeout=15, read_timeout=90, max_pool_connections=8,
    retries={"mode": "standard", "total_max_attempts": 8},
    s3={"addressing_style": "path"},
)


def r2_client(session):
    endpoint, access_key, secret_key = r2_credentials()
    return session.create_client(
        "s3", region_name="auto", endpoint_url=endpoint, aws_access_key_id=access_key,
        aws_secret_access_key=secret_key, config=CLIENT_CONFIG.merge(Config(
            request_checksum_calculation="when_required", response_checksum_validation="when_required",
        )),
    )


def max_degree_bytes(width, height):
    blocks = math.ceil(width / TILE_SIZE) * math.ceil(height / TILE_SIZE)
    return FIXED_HEADER.size + 4 * (blocks + 1) + blocks * MAX_BLOCK_BYTES


def pack_blocks(raster, window, output_path, vertical_epsg=0, *, horizontal_epsg=None,
                sample_scale=1.0, sample_offset=0.0, alpha_band=None, sample_mask=None):
    width, height = int(window.width), int(window.height)
    columns, rows = math.ceil(width / TILE_SIZE), math.ceil(height / TILE_SIZE)
    header_size = FIXED_HEADER.size + 4 * (rows * columns + 1)
    transform = raster.window_transform(window)
    offsets = []
    block = np.empty((TILE_SIZE, TILE_SIZE), dtype="<f4")
    with output_path.open("wb") as output:
        output.seek(header_size)
        for y in range(0, height, TILE_SIZE):
            stripe = Window(window.col_off, window.row_off + y, width, min(TILE_SIZE, height - y))
            # The supported integer source samples are also exactly representable in Float32.
            if sample_scale == 1 and sample_offset == 0:
                source = raster.read(1, window=stripe, masked=True, out_dtype="float32").filled(np.nan)
            else:
                native = raster.read(1, window=stripe, masked=True, out_dtype="float64").filled(np.nan)
                source = (native * sample_scale + sample_offset).astype("<f4")
            if alpha_band is not None:
                source[raster.read(alpha_band, window=stripe) == 0] = np.nan
            if sample_mask is not None:
                source[~sample_mask(source, stripe)] = np.nan
            if np.isinf(source).any():
                raise ReleaseError(f"Nonfinite terrain value in {raster.name}.")
            for x in range(0, width, TILE_SIZE):
                offsets.append(output.tell())
                cells = source[:, x:x + TILE_SIZE]
                if np.isnan(cells).all():
                    continue
                block.fill(np.nan)
                block[:cells.shape[0], :cells.shape[1]] = cells
                # Byte planes keep the Float32 bits and compress their repeated high bytes together.
                data = block.view("u1").reshape(-1, 4).T if horizontal_epsg is not None else block
                payload = zlib.compress(data.tobytes(), level=1, wbits=31)
                if len(payload) > MAX_BLOCK_BYTES:
                    raise ReleaseError(f"Unexpected compressed block size in {raster.name}.")
                output.write(payload)
        offsets.append(output.tell())
        output.seek(0)
        output.write(FIXED_HEADER.pack(
            b"G30A" if horizontal_epsg is None else b"G30D", width, height,
            transform.c, transform.f, transform.a, -transform.e, header_size,
            vertical_epsg if horizontal_epsg is None else horizontal_epsg,
        ))
        output.write(struct.pack(f"<{len(offsets)}I", *offsets))


def read_remote(operation, key):
    try:
        return operation(Bucket=BUCKET, Key=key)
    except ClientError as error:
        if error.response["ResponseMetadata"]["HTTPStatusCode"] == 404:
            return None
        raise


def put_immutable(client, key, content, length, digest, content_type, metadata=None):
    try:
        result = client.put_object(
            Bucket=BUCKET, Key=key, Body=content, ContentLength=length,
            ContentMD5=base64.b64encode(digest).decode("ascii"),
            ContentType=content_type, Metadata=metadata or {}, IfNoneMatch="*",
        )
    except ClientError as error:
        if error.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
            raise
        # A previous attempt can commit before the client receives its response.
        result = client.head_object(Bucket=BUCKET, Key=key)
        if metadata is not None and result.get("Metadata") != metadata:
            raise ReleaseError(f"R2 object metadata differs at {key}.")
    if result.get("ETag", "").strip('"') != digest.hex():
        raise ReleaseError(f"R2 object contents differ at {key}.")


def download_raster(fetch, path, source_key, size, content_range=None):
    # Retry partial body failures as well as status failures handled by botocore.
    for attempt in range(4):
        try:
            response = fetch()
            with closing(response["Body"]) as body, path.open("wb") as target:
                if response["ContentLength"] != size:
                    raise ReleaseError(f"The source size changed for {source_key}.")
                if content_range is not None and response.get("ContentRange") != content_range:
                    raise ReleaseError(f"R2 returned an incorrect archive range for {source_key}.")
                shutil.copyfileobj(body, target, length=1024 * 1024)
            if path.stat().st_size != size:
                raise OSError("Incomplete download")
            return
        except (BotoCoreError, OSError):
            if attempt == 3:
                raise
            time.sleep(2 ** attempt)


def download_archive_member(client, archive, key, offset, size, path, *, archive_etag=None):
    interval = f"{offset}-{offset + size - 1}"
    def fetch():
        condition = {"IfMatch": archive_etag} if archive_etag is not None else {}
        return client.get_object(Bucket=BUCKET, Key=archive.key, Range=f"bytes={interval}", **condition)
    download_raster(fetch, path, key, size, f"bytes {interval}/{archive.size}")


def packed_inventory(client, degree_prefix, degrees, maximum_size):
    expected = {degree.output_key: degree for degree in degrees}
    coverage = bytearray(360 * 180 // 8)
    size = 0
    count = 0
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=degree_prefix):
        for entry in page.get("Contents", []):
            key = entry["Key"]
            degree = expected.pop(key, None)
            if degree is None or not FIXED_HEADER.size <= entry["Size"] <= maximum_size:
                raise ReleaseError(f"Unexpected packed degree in R2 at {key}.")
            index = (degree.south + 90) * 360 + degree.west + 180
            coverage[index // 8] |= 1 << (index % 8)
            size += entry["Size"]
            count += 1
    if expected:
        raise ReleaseError(f"R2 is missing {len(expected)} packed degrees, including {next(iter(expected))}.")
    return {"coverage": base64.b64encode(coverage).decode("ascii"), "tileCount": count, "packedBytes": size}


def publish_manifest(client, manifest):
    content = (json.dumps(manifest, separators=(",", ":"), sort_keys=True) + "\n").encode("ascii")
    key = f"{manifest['release']}/manifest.json"
    put_immutable(client, key, content, len(content), hashlib.md5(content).digest(), "application/json")


def verify_manifest(client, manifest):
    release = manifest["release"]
    result = read_remote(client.get_object, f"{release}/manifest.json")
    if result is None:
        raise ReleaseError(f"The R2 manifest for {release} is missing.")
    with closing(result["Body"]) as body:
        if result["ContentLength"] > MANIFEST_MAX_BYTES or json.loads(body.read(MANIFEST_MAX_BYTES + 1)) != manifest:
            raise ReleaseError(f"The R2 manifest for {release} does not match the verified degree inventory.")
    print(f"Verified R2 {release}: {manifest['tileCount']:,} degrees, {manifest['packedBytes']:,} packed bytes.")
