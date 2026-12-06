"""Pack Mapterhorn's GLO-30 and the supplemental south-polar degrees in R2."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import dataclass
import hashlib
import json
import math
from pathlib import Path
import re
import shutil
import struct
from tempfile import TemporaryDirectory
import time
import zlib

from botocore import UNSIGNED
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session
import numpy as np
import rasterio

from r2_release import MANIFEST_MAX_BYTES, ReleaseError, r2_credentials
from transfer_glo30_archive import ARCHIVE_BYTES, ARCHIVE_MD5, BUCKET, INDEX_KEY, KEY as ARCHIVE_KEY


RELEASE = "glo30-mapterhorn-v1"
SOURCE_ENDPOINT = "https://opentopography.s3.sdsc.edu"
SOURCE_BUCKET = "raster"
SOURCE_PREFIX = "COP30/COP30_hh/"
TILE_NAME = re.compile(r"Copernicus_DSM_(?:COG_)?10_([NS])(\d{2})_00_([EW])(\d{3})_00_DEM\.tif")
ARCHIVE_NAMES_SHA256 = "d745ba6d7abd6bbcc6779d03bcb0ff46592390c048ac99fba60660ac98a147de"
POLAR_CATALOG_SHA256 = "5ab0b6145be5bf35f9c736192f59eead8307e3a37cc39da3f2d44ba191c7ee75"
INDEX_MAX_BYTES = 4_000_000
DEGREE_PREFIX = f"{RELEASE}/degrees/"
MANIFEST_KEY = f"{RELEASE}/manifest.json"
FORMAT = "g30a"
TILE_SIZE = 256
TILE_BYTES = TILE_SIZE * TILE_SIZE * 4
MAX_BLOCK_BYTES = TILE_BYTES + 1024
MAX_DEGREE_BYTES = 48 + 4 * (15 * 15 + 1) + 15 * 15 * MAX_BLOCK_BYTES
FIXED_HEADER = struct.Struct("<4sHH4dII")
CLIENT_CONFIG = Config(
    connect_timeout=15, read_timeout=90, max_pool_connections=8,
    retries={"mode": "standard", "total_max_attempts": 8},
    s3={"addressing_style": "path"},
)


@dataclass(frozen=True)
class Degree:
    key: str
    size: int
    south: int
    west: int
    offset: int | None = None

    @property
    def output_key(self):
        return f"{DEGREE_PREFIX}{self.south}/{self.west}.g30"


def catalog_degree(key, size, prefix, offset=None):
    match = TILE_NAME.fullmatch(key.removeprefix(prefix)) if key.startswith(prefix) else None
    if not match or type(size) is not int or not 1 <= size <= 100_000_000:
        raise ReleaseError(f"Unexpected source catalog entry {key}.")
    ns, latitude, ew, longitude = match.groups()
    south = int(latitude) * (-1 if ns == "S" else 1)
    west = int(longitude) * (-1 if ew == "W" else 1)
    if not (-90 <= south < 90 and -180 <= west < 180):
        raise ReleaseError(f"Unexpected source grid coordinates in {key}.")
    return Degree(key, size, south, west, offset)


def read_archive_index(destination):
    result = destination.get_object(Bucket=BUCKET, Key=INDEX_KEY)
    with closing(result["Body"]) as body:
        if not 1 <= result["ContentLength"] <= INDEX_MAX_BYTES:
            raise ReleaseError("The Mapterhorn archive index has an invalid size.")
        index = json.loads(body.read(INDEX_MAX_BYTES + 1))
    if not isinstance(index, list) or len(index) != 24_675:
        raise ReleaseError("The Mapterhorn archive index has an unexpected number of TIFFs.")
    degrees = []
    end = 0
    for row in index:
        if not isinstance(row, list) or len(row) != 3 or not isinstance(row[0], str):
            raise ReleaseError("The Mapterhorn archive index contains an invalid entry.")
        key, offset, size = row
        degree = catalog_degree(key, size, "files/", offset)
        if type(offset) is not int or offset < end or offset % 512 or offset + size > ARCHIVE_BYTES:
            raise ReleaseError(f"Invalid TIFF offset in the Mapterhorn archive for {key}.")
        end = offset + size
        degrees.append(degree)
    names = "".join(f"{key}\n" for key in sorted(degree.key for degree in degrees))
    if hashlib.sha256(names.encode("ascii")).hexdigest() != ARCHIVE_NAMES_SHA256:
        raise ReleaseError("The Mapterhorn archive index differs from the original bounds inventory.")
    return degrees


def read_polar_catalog(source):
    degrees = []
    for latitude in range(86, 91):
        prefix = f"{SOURCE_PREFIX}Copernicus_DSM_10_S{latitude}_00_"
        page = source.list_objects_v2(Bucket=SOURCE_BUCKET, Prefix=prefix)
        if page.get("IsTruncated") or len(page.get("Contents", [])) != 360:
            raise ReleaseError(f"Unexpected OpenTopography inventory for latitude −{latitude}°.")
        for entry in page.get("Contents", []):
            degrees.append(catalog_degree(entry["Key"], entry["Size"], SOURCE_PREFIX))
    degrees.sort(key=lambda degree: degree.key)
    digest = hashlib.sha256()
    for degree in degrees:
        digest.update(f"{degree.key}\t{degree.size}\n".encode("ascii"))
    actual = digest.hexdigest()
    if actual != POLAR_CATALOG_SHA256:
        raise ReleaseError(f"The OpenTopography polar catalog changed (SHA-256 {actual}).")
    return degrees


def download_degree(source, destination, degree, path):
    # Retry partial body failures as well as status failures handled by botocore.
    for attempt in range(4):
        try:
            if degree.offset is None:
                response = source.get_object(Bucket=SOURCE_BUCKET, Key=degree.key)
            else:
                interval = f"{degree.offset}-{degree.offset + degree.size - 1}"
                response = destination.get_object(Bucket=BUCKET, Key=ARCHIVE_KEY, Range=f"bytes={interval}")
            with closing(response["Body"]) as body, path.open("wb") as target:
                if response["ContentLength"] != degree.size:
                    raise ReleaseError(f"The source size changed for {degree.key}.")
                if degree.offset is not None and response.get("ContentRange") != f"bytes {interval}/{ARCHIVE_BYTES}":
                    raise ReleaseError(f"R2 returned an incorrect archive range for {degree.key}.")
                shutil.copyfileobj(body, target, length=1024 * 1024)
            if path.stat().st_size != degree.size:
                raise OSError("Incomplete download")
            return
        except (BotoCoreError, OSError):
            if attempt == 3:
                raise
            time.sleep(2 ** attempt)


def pack_degree(source_path, output_path, degree):
    with rasterio.open(source_path) as raster:
        width, height = raster.width, raster.height
        transform = raster.transform
        west, north, dx, dy = transform.c, transform.f, transform.a, -transform.e
        shared_edges = 0 if "_COG_" in degree.key else 1
        if (
            raster.driver != "GTiff" or raster.count != 1 or raster.dtypes != ("float32",)
            or raster.crs is None or raster.crs.to_epsg() != 4326
            or raster.tags().get("AREA_OR_POINT") != "Point" or transform.b != 0 or transform.d != 0
            or height - shared_edges != 3600 or width - shared_edges not in (360, 720, 1200, 1800, 2400, 3600)
            or not math.isclose(dx, 1 / (width - shared_edges), abs_tol=1e-12)
            or not math.isclose(dy, 1 / (height - shared_edges), abs_tol=1e-12)
            or raster.scales != (1.0,) or raster.offsets != (0.0,)
            or not math.isclose(west + dx / 2, degree.west, rel_tol=0, abs_tol=1e-7)
            or not math.isclose(north - dy / 2, degree.south + 1, rel_tol=0, abs_tol=1e-7)
        ):
            raise ReleaseError(f"Unexpected native grid for {degree.key}.")

        source = raster.read(1, masked=True).filled(np.nan)
    if np.isinf(source).any():
        raise ReleaseError(f"Nonfinite terrain value in {degree.key}.")

    columns, rows = math.ceil(width / TILE_SIZE), math.ceil(height / TILE_SIZE)
    header_size = FIXED_HEADER.size + 4 * (rows * columns + 1)
    offsets = []
    block = np.empty((TILE_SIZE, TILE_SIZE), dtype="<f4")
    with output_path.open("wb") as output:
        output.seek(header_size)
        for y in range(0, height, TILE_SIZE):
            for x in range(0, width, TILE_SIZE):
                offsets.append(output.tell())
                cells = source[y:y + TILE_SIZE, x:x + TILE_SIZE]
                if np.isnan(cells).all():
                    continue
                block.fill(np.nan)
                block[:cells.shape[0], :cells.shape[1]] = cells
                payload = zlib.compress(block.tobytes(), level=1, wbits=31)
                if len(payload) > MAX_BLOCK_BYTES:
                    raise ReleaseError(f"Unexpected compressed block size in {degree.key}.")
                output.write(payload)
        offsets.append(output.tell())
        output.seek(0)
        output.write(FIXED_HEADER.pack(b"G30A", width, height, west, north, dx, dy, header_size, 0))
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
    if result.get("ETag", "").strip('"') != digest.hex():
        raise ReleaseError(f"R2 object contents differ at {key}.")


def import_degree(source, destination, degree):
    metadata = {"format": FORMAT, "source-key": degree.key, "source-size": str(degree.size)}
    previous = read_remote(destination.head_object, degree.output_key)
    if previous is not None:
        if previous.get("Metadata") != metadata or not FIXED_HEADER.size <= previous["ContentLength"] <= MAX_DEGREE_BYTES:
            raise ReleaseError(f"An incompatible object already exists at {degree.output_key}.")
        return False

    with TemporaryDirectory(prefix="elevation-glo30-") as directory:
        source_path = Path(directory) / "source.tif"
        output_path = Path(directory) / "degree.g30"
        download_degree(source, destination, degree, source_path)
        pack_degree(source_path, output_path, degree)
        with output_path.open("rb") as content:
            digest = hashlib.file_digest(content, "md5").digest()
            content.seek(0)
            put_immutable(destination, degree.output_key, content, output_path.stat().st_size,
                          digest, "application/octet-stream", metadata)
    return True


def import_shard(source, destination, degrees, shard, shards):
    work = degrees[shard::shards]
    print(f"Shard {shard + 1}/{shards}, {len(work)} degrees, {sum(degree.size for degree in work):,} source bytes.")
    with ThreadPoolExecutor(max_workers=4) as executor:
        uploaded = 0
        for start in range(0, len(work), 20):
            batch = work[start:start + 20]
            uploaded += sum(executor.map(lambda degree: import_degree(source, destination, degree), batch))
            print(f"Shard {shard + 1}/{shards}: {start + len(batch)}/{len(work)} degrees verified, {uploaded} uploaded.")


def expected_manifest(client, degrees):
    expected = {degree.output_key: degree for degree in degrees}
    coverage = bytearray(360 * 180 // 8)
    size = 0
    count = 0
    for page in client.get_paginator("list_objects_v2").paginate(Bucket=BUCKET, Prefix=DEGREE_PREFIX):
        for entry in page.get("Contents", []):
            key = entry["Key"]
            degree = expected.pop(key, None)
            if degree is None or not FIXED_HEADER.size <= entry["Size"] <= MAX_DEGREE_BYTES:
                raise ReleaseError(f"Unexpected packed degree in R2 at {key}.")
            index = (degree.south + 90) * 360 + degree.west + 180
            coverage[index // 8] |= 1 << (index % 8)
            size += entry["Size"]
            count += 1
    if expected:
        raise ReleaseError(f"R2 is missing {len(expected)} packed degrees, including {next(iter(expected))}.")
    return {
        "schema": 1, "dataset": "glo30", "release": RELEASE, "scope": "global",
        "verticalDatum": "EPSG:3855", "coverage": base64.b64encode(coverage).decode("ascii"),
        "sourceArchiveMd5": ARCHIVE_MD5, "polarCatalogSha256": POLAR_CATALOG_SHA256,
        "tileCount": count, "packedBytes": size,
    }


def verify_manifest(client, manifest):
    result = read_remote(client.get_object, MANIFEST_KEY)
    if result is None:
        raise ReleaseError(f"The R2 manifest for {RELEASE} is missing.")
    with closing(result["Body"]) as body:
        if result["ContentLength"] > MANIFEST_MAX_BYTES or json.loads(body.read(MANIFEST_MAX_BYTES + 1)) != manifest:
            raise ReleaseError(f"The R2 manifest for {RELEASE} does not match the verified degree inventory.")
    print(f"Verified R2 {RELEASE}: {manifest['tileCount']:,} degrees, {manifest['packedBytes']:,} packed bytes.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    import_parser = commands.add_parser("import", help="Download, pack and upload a shard")
    import_parser.add_argument("--shard", type=int, required=True)
    import_parser.add_argument("--shards", type=int, required=True)
    commands.add_parser("publish", help="Verify all degree objects and make the immutable release visible")
    commands.add_parser("verify", help="Compare the R2 release manifest with the entire degree inventory")
    arguments = parser.parse_args()
    if arguments.command == "import" and not 0 <= arguments.shard < arguments.shards <= 256:
        parser.error("Use 1 to 256 shards and a zero-based shard number.")

    try:
        endpoint, access_key, secret_key = r2_credentials()
        session = Session()
        client = session.create_client(
            "s3", region_name="auto", endpoint_url=endpoint, aws_access_key_id=access_key,
            aws_secret_access_key=secret_key, config=CLIENT_CONFIG.merge(Config(
                request_checksum_calculation="when_required", response_checksum_validation="when_required",
            )),
        )
        source = session.create_client(
            "s3", region_name="us-west-2", endpoint_url=SOURCE_ENDPOINT,
            config=CLIENT_CONFIG.merge(Config(signature_version=UNSIGNED)),
        )
        degrees = read_archive_index(client) + read_polar_catalog(source)
        if len({(degree.south, degree.west) for degree in degrees}) != len(degrees):
            raise ReleaseError("The global source catalog contains duplicate coordinates.")
        if arguments.command == "import":
            import_shard(source, client, degrees, arguments.shard, arguments.shards)
        else:
            manifest = expected_manifest(client, degrees)
            if arguments.command == "publish":
                content = (json.dumps(manifest, separators=(",", ":"), sort_keys=True) + "\n").encode("ascii")
                put_immutable(client, MANIFEST_KEY, content, len(content), hashlib.md5(content).digest(), "application/json")
            verify_manifest(client, manifest)
    except ReleaseError as error:
        parser.exit(1, f"{error}\n")
    except ClientError as error:
        status = error.response["ResponseMetadata"]["HTTPStatusCode"]
        parser.exit(1, f"{error.operation_name} returned HTTP {status}.\n")
    except (BotoCoreError, OSError, ValueError) as error:
        parser.exit(1, f"{arguments.command} failed with {type(error).__name__}.\n")


if __name__ == "__main__":
    main()
