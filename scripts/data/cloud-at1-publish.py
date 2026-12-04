"""Publish the release manifest once every cloud shard and the archive passed."""

import base64
from concurrent.futures import ThreadPoolExecutor
import gzip
from io import BytesIO
import json
import math
from pathlib import Path
import struct
import subprocess
import sys

from rasterio.warp import transform

import r2_release


SOURCE_MD5 = "5fb10eee3b3141d1432617222f2ca42c"
RELEASE = "at1-2025-v1"
BLOCK_SIZE = 256
BLOCK_BYTES = BLOCK_SIZE * BLOCK_SIZE * 4


def verify_reference_points(content, options):
    manifest = json.loads(content)
    points = json.loads(Path(__file__).with_name("cloud-at1-reference-points.json").read_bytes())
    if points["release"] != RELEASE or len(points["probes"]) != 27:
        raise ValueError("The source-backed reference points are missing.")
    coverage = base64.b64decode(manifest["coverage"], validate=True)

    def verify(point):
        [easting], [northing] = transform("EPSG:4326", "EPSG:3035", [point["longitude"]], [point["latitude"]])
        tile_x, column = divmod(math.floor(easting + 0.5), BLOCK_SIZE)
        tile_y, from_south = divmod(math.ceil(northing - 0.5), BLOCK_SIZE)
        x, y = tile_x - manifest["minTileX"], tile_y - manifest["minTileY"]
        width, height = manifest["width"], manifest["height"]
        index = y * width + x
        value = None
        if 0 <= x < width and 0 <= y < height and coverage[index // 8] & (1 << (index % 8)):
            key = f"{r2_release.REMOTE}/{RELEASE}/tiles/{tile_x}/{tile_y}.f32.gz"
            result = subprocess.run(["rclone", "cat", "--count", str(BLOCK_BYTES + 1025), key], **options)
            with gzip.GzipFile(fileobj=BytesIO(result.stdout)) as compressed:
                block = compressed.read(BLOCK_BYTES + 1)
            if len(block) != BLOCK_BYTES:
                raise ValueError(f"Reference {point['name']} has an unexpected raster block size.")
            row = BLOCK_SIZE - 1 - from_south
            sample, = struct.unpack_from("<f", block, (row * BLOCK_SIZE + column) * 4)
            if not math.isnan(sample):
                value = sample
        if value != point.get("nativeElevation"):
            raise ValueError(f"R2 raster does not match the source around {point['name']}.")

    with ThreadPoolExecutor(max_workers=8) as pool:
        list(pool.map(verify, points["probes"]))
    print("Verified 27 R2 reference points against the original Austria source, including all nine states.")


def main(path):
    content = path.read_bytes()
    r2_release.validate_manifest(content, RELEASE, "national")
    reference = Path(__file__).with_name("cloud-at1-reference-manifest.json")
    if content != reference.read_bytes():
        raise ValueError("The complete cloud raster does not match the independently verified manifest.")
    environment = r2_release.rclone_environment()
    options = dict(env=environment, check=True, timeout=180, stdin=subprocess.DEVNULL, capture_output=True)
    archive_path = f"{r2_release.REMOTE}/sources/at1/{SOURCE_MD5}.tar"
    checksum = subprocess.run(["rclone", "md5sum", archive_path], **options)
    if not checksum.stdout.startswith(f"{SOURCE_MD5} ".encode("ascii")):
        raise ValueError("The original R2 source archive checksum is missing or different.")
    verify_reference_points(content, options)
    destination = f"{r2_release.REMOTE}/{RELEASE}/manifest.json"
    subprocess.run(["rclone", "copyto", str(path), destination, "--immutable", "--checksum"], **options)
    if r2_release.read_manifest("rclone", environment, RELEASE) != content:
        raise ValueError("The published R2 manifest differs from the verified release.")
    print(f"R2 manifest for {RELEASE} matches all verified raster shards and the verified source archive.")


if __name__ == "__main__":
    try:
        main(Path(sys.argv[1]))
    except (OSError, ValueError, r2_release.ReleaseError, subprocess.SubprocessError) as error:
        print(f"Could not publish the verified R2 release ({type(error).__name__}): {error}", file=sys.stderr)
        sys.exit(1)
