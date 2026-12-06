"""Import the native Mapterhorn ÍslandsDEM sheet and publish its R2 manifest."""

import argparse
import base64
from contextlib import closing
import csv
from io import StringIO
import math
import re
import tarfile

from botocore.exceptions import BotoCoreError, ClientError
from botocore.session import Session

from packed_raster import FIXED_HEADER, TILE_SIZE, publish_manifest, r2_client, read_remote, verify_manifest
from projected_import import archive_bounds, archive_rows, geographic_bounds, import_sheet, sheet_metadata
from r2_release import ReleaseError
from transfer_glo30_archive import BUCKET, ICELAND, TransferError


RELEASE = "is-mapterhorn-v1"
RASTER_PREFIX = f"{RELEASE}/rasters/"
RASTER_KEY = f"{RASTER_PREFIX}{ICELAND.name}/0.g30"
SOURCE_FILE = "IslandsDEMv1.0_10x10m_isn2016_zmasl.tif"
LAYER = {
    "source": ICELAND.name, "resolution": 10, "epsg": 8088, "verticalDatum": "EPSG:8089",
    "producer": "Natural Science Institute of Iceland",
    "attribution": "ÍslandsDEM v1.0 © Natural Science Institute of Iceland, CC BY 4.0, via Mapterhorn",
}
GRID_WIDTH, GRID_HEIGHT = 150, 60
GRID_WEST, GRID_SOUTH = -270, 620  # Tenths of a degree.


def raster_record(client):
    rows = csv.DictReader(StringIO(archive_bounds(client, ICELAND).decode("utf-8-sig"), newline=""))
    row = next(rows, None)
    if row is None or row["filename"] != SOURCE_FILE or next(rows, None) is not None:
        raise ReleaseError("The Iceland archive bounds must identify its single ÍslandsDEM sheet.")
    width, height = int(row["width"]), int(row["height"])
    if (width, height) != (52_000, 37_000):
        raise ReleaseError("Unexpected ÍslandsDEM dimensions.")
    return [ICELAND.name, 0, *geographic_bounds(row), width, height]


def raster_bytes(client, row, width, height):
    info = read_remote(client.head_object, RASTER_KEY)
    if info is None or info.get("Metadata") != sheet_metadata(ICELAND, row):
        raise ReleaseError(f"Missing or incompatible packed ÍslandsDEM at {RASTER_KEY}.")
    blocks = math.ceil(width / TILE_SIZE) * math.ceil(height / TILE_SIZE)
    header_bytes = FIXED_HEADER.size + 4 * (blocks + 1)
    length = info["ContentLength"]
    etag = info.get("ETag", "")
    if not header_bytes < length <= 0xFFFFFFFF or not re.fullmatch(r'"[0-9a-f]{32}"', etag):
        raise ReleaseError("Unexpected packed ÍslandsDEM size or checksum.")

    response = client.get_object(Bucket=BUCKET, Key=RASTER_KEY, Range=f"bytes=0-{FIXED_HEADER.size - 1}", IfMatch=etag)
    with closing(response["Body"]) as body:
        if response.get("ContentRange") != f"bytes 0-{FIXED_HEADER.size - 1}/{length}":
            raise ReleaseError("R2 returned an invalid packed ÍslandsDEM header range.")
        header = body.read(FIXED_HEADER.size)
    if header != FIXED_HEADER.pack(b"G30D", width, height, 2_440_000, 480_000, 10, 10, header_bytes, LAYER["epsg"]):
        raise ReleaseError("The packed ÍslandsDEM header differs from the native grid.")
    return length


def make_manifest(client, row):
    record = raster_record(client)
    _, _, west, south, east, north, width, height = record
    first_x, last_x = math.floor(west * 10) - GRID_WEST, math.floor(east * 10) - GRID_WEST
    first_y, last_y = math.floor(south * 10) - GRID_SOUTH, math.floor(north * 10) - GRID_SOUTH
    if not 0 <= first_x <= last_x < GRID_WIDTH or not 0 <= first_y <= last_y < GRID_HEIGHT:
        raise ReleaseError("Out-of-range ÍslandsDEM bounds.")
    coverage = bytearray((GRID_WIDTH * GRID_HEIGHT + 7) // 8)
    for y in range(first_y, last_y + 1):
        for x in range(first_x, last_x + 1):
            index = y * GRID_WIDTH + x
            coverage[index // 8] |= 1 << (index % 8)
    layer = {
        "id": ICELAND.name, "resolution": LAYER["resolution"], "verticalDatum": LAYER["verticalDatum"],
        "producer": LAYER["producer"], "attribution": LAYER["attribution"], "sourceArchiveMd5": ICELAND.md5,
    }
    return {
        "schema": 1, "dataset": "is-dem", "release": RELEASE, "scope": "national",
        "layers": [layer], "coverage": base64.b64encode(coverage).decode("ascii"),
        "rasters": [record], "tileCount": 1, "packedBytes": raster_bytes(client, row, width, height),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    import_parser = commands.add_parser("import", help="Download, pack and upload the ÍslandsDEM sheet")
    import_parser.add_argument("--shard", type=int, choices=[0], required=True)
    import_parser.add_argument("--shards", type=int, choices=[1], required=True)
    commands.add_parser("publish", help="Verify and publish the ÍslandsDEM manifest")
    commands.add_parser("verify", help="Verify the complete ÍslandsDEM R2 release")
    arguments = parser.parse_args()

    try:
        client = r2_client(Session())
        (row,) = archive_rows(client, ICELAND)
        if row[0] != f"files/{SOURCE_FILE}":
            raise ReleaseError("The archive TIFF index does not identify ÍslandsDEM v1.0.")
        if arguments.command == "import":
            uploaded = import_sheet(client, ICELAND, LAYER, 0, row, RASTER_PREFIX)
            print(f"ÍslandsDEM sheet verified in R2, {int(uploaded)} uploaded.")
        else:
            manifest = make_manifest(client, row)
            if arguments.command == "publish":
                publish_manifest(client, manifest)
            verify_manifest(client, manifest)
    except (ReleaseError, TransferError) as error:
        parser.exit(1, f"{error}\n")
    except ClientError as error:
        status = error.response["ResponseMetadata"]["HTTPStatusCode"]
        parser.exit(1, f"{error.operation_name} returned HTTP {status}.\n")
    except (BotoCoreError, OSError, ValueError, tarfile.TarError) as error:
        parser.exit(1, f"{arguments.command} failed with {type(error).__name__}.\n")


if __name__ == "__main__":
    main()
