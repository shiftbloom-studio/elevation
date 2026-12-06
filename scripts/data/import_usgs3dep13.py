"""Pack Mapterhorn's USGS 3DEP 1/3-arc-second bare-earth raster in private R2."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import dataclass
import hashlib
import json
import math
from pathlib import Path
import re
from tempfile import TemporaryDirectory

from botocore import UNSIGNED
from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session
import rasterio
from rasterio.windows import Window

from packed_raster import (
    CLIENT_CONFIG, FIXED_HEADER, FORMAT, download_archive_member, download_raster, max_degree_bytes,
    pack_blocks, packed_inventory, publish_manifest, put_immutable, r2_client, read_remote, verify_manifest,
)
from r2_release import ReleaseError
from transfer_glo30_archive import BUCKET, USGS3DEP13


RELEASE = "usgs3dep13-mapterhorn-v1"
DEGREE_PREFIX = f"{RELEASE}/degrees/"
TILE_NAME = re.compile(r"USGS_13_([ns])(\d{2})([ew])(\d{3})(?:_(\d{8}))?\.tif")
ARCHIVE_NAMES_SHA256 = "99d3675bfc9df8a1dd80d23d41ea025e0d961a32e91e5169aa9a97e3ddcebdeb"
ALASKA_CATALOG = Path(__file__).with_name("usgs3dep13-alaska.tsv")
ALASKA_CATALOG_SHA256 = "e2c608e44c366ca558a0da597bc53ff6ff28567a151d2ca4e6e6b7358c08788e"
ALASKA_PREFIX = "StagedProducts/Elevation/13/TIFF/current/"
INDEX_MAX_BYTES = 500_000
CORE_SIZE = 10_800
OVERLAP = 6
EDGE_TOLERANCE = 1e-6
STEP_TOLERANCE = 1e-10
MAX_DEGREE_BYTES = max_degree_bytes(CORE_SIZE, CORE_SIZE)
NAVD88 = 5703


@dataclass(frozen=True)
class Degree:
    key: str
    size: int
    south: int
    west: int
    offset: int | None = None
    date: str = ""
    etag: str | None = None

    @property
    def output_key(self):
        return f"{DEGREE_PREFIX}{self.south}/{self.west}.g30"


def read_archive_degrees(client):
    result = client.get_object(Bucket=BUCKET, Key=USGS3DEP13.index_key)
    with closing(result["Body"]) as body:
        if not 1 <= result["ContentLength"] <= INDEX_MAX_BYTES:
            raise ReleaseError("The Mapterhorn USGS archive index has an invalid size.")
        encoded = body.read(INDEX_MAX_BYTES + 1)
    if hashlib.sha256(encoded).hexdigest() != result.get("Metadata", {}).get("sha256"):
        raise ReleaseError("The Mapterhorn USGS archive index failed its SHA-256 check.")
    rows = json.loads(encoded)
    if not isinstance(rows, list) or len(rows) != USGS3DEP13.tiff_count:
        raise ReleaseError("The Mapterhorn USGS archive index has an unexpected number of TIFFs.")

    degrees = {}
    names = []
    end = 0
    for row in rows:
        if not isinstance(row, list) or len(row) != 3 or not isinstance(row[0], str):
            raise ReleaseError("The Mapterhorn USGS archive index contains an invalid entry.")
        key, offset, size = row
        match = TILE_NAME.fullmatch(key.removeprefix("files/")) if key.startswith("files/") else None
        if (
            not match or type(size) is not int or not 1 <= size <= 600_000_000
            or type(offset) is not int or offset < end or offset % 512 or offset + size > USGS3DEP13.size
        ):
            raise ReleaseError(f"Unexpected Mapterhorn USGS archive entry {key}.")
        ns, latitude, ew, longitude, date = match.groups()
        south = int(latitude) * (-1 if ns == "s" else 1) - 1
        west = int(longitude) * (-1 if ew == "w" else 1)
        if not -90 <= south < 90 or not -180 <= west < 180:
            raise ReleaseError(f"Unexpected USGS grid coordinates in {key}.")
        end = offset + size
        names.append(f"{key}\n")
        coordinates = south, west
        degree = Degree(key, size, south, west, offset, date or "")
        previous = degrees.get(coordinates)
        # One degree contains both the original undated sheet and a dated revision.
        if previous is None or degree.date > previous.date:
            degrees[coordinates] = degree
    if hashlib.sha256("".join(sorted(names)).encode("ascii")).hexdigest() != ARCHIVE_NAMES_SHA256:
        raise ReleaseError("The Mapterhorn USGS archive differs from the original bounds inventory.")
    if len(degrees) != 1391:
        raise ReleaseError("Unexpected number of unique degrees in the Mapterhorn USGS archive.")
    return sorted(degrees.values(), key=lambda degree: degree.offset)


def read_alaska_degrees():
    encoded = ALASKA_CATALOG.read_bytes()
    if hashlib.sha256(encoded).hexdigest() != ALASKA_CATALOG_SHA256:
        raise ReleaseError("The pinned USGS Alaska supplement catalog changed.")
    degrees = []
    for row in encoded.decode("ascii").splitlines():
        key, length, etag = row.split("\t")
        match = TILE_NAME.fullmatch(key.rsplit("/", 1)[-1])
        if not key.startswith(ALASKA_PREFIX) or not match or not re.fullmatch(r'"[a-f0-9]{32}(?:-\d+)?"', etag):
            raise ReleaseError(f"Invalid pinned Alaska supplement object {key}.")
        ns, latitude, ew, longitude, date = match.groups()
        south, west, size = int(latitude) - 1, -int(longitude), int(length)
        if ns != "n" or ew != "w" or date or not 65 <= south < 69 or not -169 <= west < -140 or not 1 <= size <= 600_000_000:
            raise ReleaseError(f"Unexpected Alaska supplement grid or size for {key}.")
        degrees.append(Degree(key, size, south, west, etag=etag))
    return degrees


def pack_degree(source_path, output_path, degree):
    with rasterio.open(source_path) as raster:
        window = Window(OVERLAP, OVERLAP, CORE_SIZE, CORE_SIZE)
        transform = raster.window_transform(window)
        if (
            raster.driver != "GTiff" or raster.count != 1 or raster.dtypes != ("float32",)
            or raster.crs is None or raster.crs.to_epsg() != 4269
            or raster.tags().get("AREA_OR_POINT") not in ("Area", "Point") or transform.b != 0 or transform.d != 0
            or raster.height != CORE_SIZE + 2 * OVERLAP
            or raster.width not in (CORE_SIZE + OVERLAP, CORE_SIZE + 2 * OVERLAP)
            or (raster.width == CORE_SIZE + OVERLAP and degree.west != 179)
            or not math.isclose(transform.a, 1 / CORE_SIZE, abs_tol=STEP_TOLERANCE)
            or not math.isclose(-transform.e, 1 / CORE_SIZE, abs_tol=STEP_TOLERANCE)
            or raster.scales != (1.0,) or raster.offsets != (0.0,)
            or raster.nodata != -999999
            or not math.isclose(transform.c, degree.west, rel_tol=0, abs_tol=EDGE_TOLERANCE)
            or not math.isclose(transform.f, degree.south + 1, rel_tol=0, abs_tol=EDGE_TOLERANCE)
            or not math.isclose(transform.c + transform.a * CORE_SIZE, degree.west + 1, rel_tol=0, abs_tol=EDGE_TOLERANCE)
            or not math.isclose(transform.f + transform.e * CORE_SIZE, degree.south, rel_tol=0, abs_tol=EDGE_TOLERANCE)
        ):
            raise ReleaseError(f"Unexpected native USGS grid for {degree.key}.")

        # GDAL exposes pixel edges for both GeoTIFF registrations. USGS documents NAVD88 for CONUS.
        navd88 = 23 <= degree.south < 50 and -126 <= degree.west < -65
        pack_blocks(raster, window, output_path, vertical_epsg=NAVD88 if navd88 else 0)


def import_degree(client, source, degree):
    metadata = {"format": FORMAT, "source-key": degree.key, "source-size": str(degree.size)}
    previous = read_remote(client.head_object, degree.output_key)
    if previous is not None:
        if previous.get("Metadata") != metadata or not FIXED_HEADER.size <= previous["ContentLength"] <= MAX_DEGREE_BYTES:
            raise ReleaseError(f"An incompatible object already exists at {degree.output_key}.")
        return False

    with TemporaryDirectory(prefix="elevation-usgs3dep13-") as directory:
        source_path = Path(directory) / "source.tif"
        output_path = Path(directory) / "degree.g30"
        if degree.offset is None:
            def fetch():
                return source.get_object(Bucket="prd-tnm", Key=degree.key, IfMatch=degree.etag)
            download_raster(fetch, source_path, degree.key, degree.size)
        else:
            download_archive_member(client, USGS3DEP13, degree.key, degree.offset, degree.size, source_path)
        pack_degree(source_path, output_path, degree)
        with output_path.open("rb") as content:
            digest = hashlib.file_digest(content, "md5").digest()
            content.seek(0)
            put_immutable(client, degree.output_key, content, output_path.stat().st_size,
                          digest, "application/octet-stream", metadata)
    return True


def import_shard(client, source, degrees, shard, shards):
    work = degrees[shard::shards]
    print(f"Shard {shard + 1}/{shards}, {len(work)} degrees, {sum(degree.size for degree in work):,} source bytes.")
    with ThreadPoolExecutor(max_workers=4) as executor:
        uploaded = 0
        for start in range(0, len(work), 8):
            batch = work[start:start + 8]
            uploaded += sum(executor.map(lambda degree: import_degree(client, source, degree), batch))
            print(f"Shard {shard + 1}/{shards}: {start + len(batch)}/{len(work)} degrees verified, {uploaded} uploaded.")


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
        session = Session()
        client = r2_client(session)
        degrees = read_archive_degrees(client) + read_alaska_degrees()
        if len(degrees) != 1447 or len({(degree.south, degree.west) for degree in degrees}) != len(degrees):
            raise ReleaseError("The combined USGS source catalog has unexpected or duplicate degrees.")
        if arguments.command == "import":
            source = session.create_client(
                "s3", region_name="us-east-1", config=CLIENT_CONFIG.merge(Config(signature_version=UNSIGNED)),
            )
            import_shard(client, source, degrees, arguments.shard, arguments.shards)
        else:
            manifest = {
                "schema": 1, "dataset": "usgs3dep13", "release": RELEASE, "scope": "national",
                "verticalDatum": "source-defined", "sourceArchiveMd5": USGS3DEP13.md5,
                "alaskaCatalogSha256": ALASKA_CATALOG_SHA256,
                **packed_inventory(client, DEGREE_PREFIX, degrees, MAX_DEGREE_BYTES),
            }
            if arguments.command == "publish":
                publish_manifest(client, manifest)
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
