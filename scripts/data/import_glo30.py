"""Pack Mapterhorn's GLO-30 and the supplemental south-polar degrees in R2."""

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
    CLIENT_CONFIG, FIXED_HEADER, FORMAT, download_archive_member, download_raster,
    max_degree_bytes, pack_blocks, packed_inventory, publish_manifest, put_immutable,
    r2_client, read_remote, verify_manifest,
)
from r2_release import ReleaseError
from transfer_glo30_archive import BUCKET, GLO30


RELEASE = "glo30-mapterhorn-v1"
SOURCE_ENDPOINT = "https://opentopography.s3.sdsc.edu"
SOURCE_BUCKET = "raster"
SOURCE_PREFIX = "COP30/COP30_hh/"
TILE_NAME = re.compile(r"Copernicus_DSM_(?:COG_)?10_([NS])(\d{2})_00_([EW])(\d{3})_00_DEM\.tif")
ARCHIVE_NAMES_SHA256 = "d745ba6d7abd6bbcc6779d03bcb0ff46592390c048ac99fba60660ac98a147de"
POLAR_CATALOG_SHA256 = "5ab0b6145be5bf35f9c736192f59eead8307e3a37cc39da3f2d44ba191c7ee75"
INDEX_MAX_BYTES = 4_000_000
DEGREE_PREFIX = f"{RELEASE}/degrees/"
MAX_DEGREE_BYTES = max_degree_bytes(3601, 3601)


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
    result = destination.get_object(Bucket=BUCKET, Key=GLO30.index_key)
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
        if type(offset) is not int or offset < end or offset % 512 or offset + size > GLO30.size:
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
    if degree.offset is None:
        def fetch():
            return source.get_object(Bucket=SOURCE_BUCKET, Key=degree.key)
        download_raster(fetch, path, degree.key, degree.size)
    else:
        download_archive_member(destination, GLO30, degree.key, degree.offset, degree.size, path)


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

        pack_blocks(raster, Window(0, 0, width, height), output_path)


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
    return {
        "schema": 1, "dataset": "glo30", "release": RELEASE, "scope": "global",
        "verticalDatum": "EPSG:3855", "sourceArchiveMd5": GLO30.md5,
        "polarCatalogSha256": POLAR_CATALOG_SHA256,
        **packed_inventory(client, DEGREE_PREFIX, degrees, MAX_DEGREE_BYTES),
    }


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
