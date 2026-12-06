"""Repackage the official Ordnance Survey OSTN15 grid for range reads in R2."""

import argparse
import hashlib
import math
from pathlib import Path
import struct
from tempfile import TemporaryDirectory
import time
import urllib.request

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session
import numpy as np
import rasterio

from packed_raster import put_immutable, r2_client, read_remote
from r2_release import ReleaseError
from regional_index import read_json, valid_release


SOURCE_URL = "https://cdn.proj.org/uk_os_OSTN15_NTv2_OSGBtoETRS.tif"
SOURCE_BYTES = 3_035_814
SOURCE_SHA256 = "5d6ed64d2119952c4c559fa1fccbc594b6520fc3ec3ef2fc10be13202c4384fa"
PACKED_SHA256 = "1eb93ddb3b2839aac6f2f0dd5b4ac4c4c5dc7d7337b3eb76434a8b5ded8783d3"
PACKED_MD5 = "82c43cfe6ee7fd3b1b750448593bf6bd"
GRID_KEY = "mh-grid-ostn15/grid.gshift"
GRID_METADATA = {"format": "ostn15v1", "source-sha256": SOURCE_SHA256, "sha256": PACKED_SHA256}
UK_SOURCES = {"ukengland", "ukscotland", "ukwales"}
WIDTH, HEIGHT = 661, 1441
WEST, NORTH, STEP_X, STEP_Y = -9, 61, 1 / 60, 1 / 120
HEADER = struct.Struct("<8sddddII")
PACKED_BYTES = HEADER.size + WIDTH * HEIGHT * 8


def pack_grid(source_path):
    with source_path.open("rb") as source:
        if source_path.stat().st_size != SOURCE_BYTES or hashlib.file_digest(source, "sha256").hexdigest() != SOURCE_SHA256:
            raise ReleaseError("The OSTN15 GeoTIFF differs from the pinned PROJ-data copy.")
    with rasterio.open(source_path) as grid:
        affine = grid.transform
        west, north = affine * (0.5, 0.5)
        if (
            grid.driver != "GTiff" or grid.crs is None or grid.crs.to_epsg() != 4277
            or (grid.width, grid.height, grid.count) != (WIDTH, HEIGHT, 4)
            or grid.tags().get("target_crs_epsg_code") != "4258" or grid.tags().get("AREA_OR_POINT") != "Point"
            or grid.descriptions[:2] != ("latitude_offset", "longitude_offset")
            or grid.tags(2).get("positive_value") != "east"
            or grid.dtypes[:2] != ("float32", "float32") or grid.units[:2] != ("arc-second", "arc-second")
            or grid.scales[:2] != (1.0, 1.0) or grid.offsets[:2] != (0.0, 0.0)
            or grid.nodatavals[:2] != (None, None) or affine.b != 0 or affine.d != 0
            or not all(math.isclose(a, b, rel_tol=0, abs_tol=1e-12) for a, b in (
                (west, WEST), (north, NORTH), (affine.a, STEP_X), (-affine.e, STEP_Y),
            ))
        ):
            raise ReleaseError("The OSTN15 GeoTIFF layout differs from the expected datum grid.")
        values = grid.read((1, 2)).astype("<f4", copy=False)
        if not np.isfinite(values).all():
            raise ReleaseError("The OSTN15 GeoTIFF contains an invalid shift sample.")
    packed = HEADER.pack(b"OSTN15v1", WEST, NORTH, STEP_X, STEP_Y, WIDTH, HEIGHT) + values.tobytes(order="C")
    if len(packed) != PACKED_BYTES or hashlib.sha256(packed).hexdigest() != PACKED_SHA256:
        raise ReleaseError("The packed OSTN15 datum grid failed its checksum.")
    return packed


def download_source(destination):
    for attempt in range(3):
        try:
            with urllib.request.urlopen(SOURCE_URL, timeout=30) as source:
                data = source.read(SOURCE_BYTES + 1)
            if len(data) == SOURCE_BYTES:
                destination.write_bytes(data)
                return
        except OSError:
            if attempt == 2:
                raise
        if attempt < 2:
            time.sleep(2 ** attempt)
    raise ReleaseError("Could not download the full pinned OSTN15 GeoTIFF from PROJ-data.")


def verify_grid(client, *, required=True):
    info = read_remote(client.head_object, GRID_KEY)
    if info is None and not required:
        return False
    if (
        info is None or info["ContentLength"] != PACKED_BYTES or info.get("Metadata") != GRID_METADATA
        or info.get("ETag", "").strip('"') != PACKED_MD5
    ):
        raise ReleaseError(f"Missing or incompatible OSTN15 grid at {GRID_KEY}.")
    print(f"Verified R2 OSTN15 datum grid at {GRID_KEY}.")
    return True


def publish_grid(client):
    if verify_grid(client, required=False):
        return
    with TemporaryDirectory(prefix="elevation-ostn15-") as directory:
        source = Path(directory) / "OSTN15.tif"
        download_source(source)
        packed = pack_grid(source)
    put_immutable(client, GRID_KEY, packed, len(packed), bytes.fromhex(PACKED_MD5), "application/octet-stream", GRID_METADATA)
    verify_grid(client)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    pack = commands.add_parser("pack", help="Pack a local copy of the pinned GeoTIFF")
    pack.add_argument("source", type=Path)
    pack.add_argument("output", type=Path)
    commands.add_parser("publish").add_argument("--when-sources", help="Only publish for a comma-separated source list containing a UK grid")
    commands.add_parser("verify").add_argument("--when-release", help="Only verify if the release includes a UK grid")
    args = parser.parse_args()
    try:
        if args.command == "pack":
            args.output.write_bytes(pack_grid(args.source))
            return
        if args.command == "publish" and args.when_sources is not None and not UK_SOURCES.intersection(args.when_sources.split(",")):
            return
        client = r2_client(Session())
        if args.command == "publish":
            publish_grid(client)
        else:
            if args.when_release is not None:
                valid_release(args.when_release)
                manifest = read_json(client, f"{args.when_release}/manifest.json")
                if not UK_SOURCES.intersection(manifest["sourceIds"]):
                    return
            verify_grid(client)
    except ClientError as error:
        parser.exit(1, f"{error.operation_name} returned HTTP {error.response['ResponseMetadata']['HTTPStatusCode']}.\n")
    except (ReleaseError, BotoCoreError, OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
