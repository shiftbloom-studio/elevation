"""Verify the Dutch AHN5 cells that predate Mapterhorn's NoData interpolation."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
import hashlib
import http.client
import json
import math
import re
from pathlib import Path
from tempfile import TemporaryDirectory
import time

import numpy as np
from rasterio.io import MemoryFile
from rasterio.windows import Window

from r2_release import ReleaseError


INVENTORY_PATH = Path(__file__).with_name("ahn5-reference-tiles.json")
INVENTORY_SHA256 = "ed936b9c8cb9f4c620c5e7572b44c849ca9ecb4c14d3ac13c8e89427515250aa"
INVENTORY_COUNT = 973
INVENTORY_BYTES = 2_828_142_998
REFERENCE_HOST = "fsn1.your-objectstorage.com"
REFERENCE_ROOT = "/hwh-ahn/AHN5/02b_DTM_5m/"
REFERENCE_CRS = 7415  # RD New and NAP height.
ARCHIVE_SHAPE = (62_500, 43_000)
ARCHIVE_TRANSFORM = (5, 0, 10_000, 0, -5, 618_750)
REFERENCE_SHAPE = (1_250, 1_000)
NO_DATA = float(np.finfo(np.float32).max)
NORMALIZATION_TOLERANCE_METRES = 0.0021  # The packaged LERC samples vary from source heights by up to 2 mm.
TILE_NAME = re.compile(r"202[34]_M5_[0-9]{2}[A-Z]{2}[12]\.TIF")
FILE_MD5 = re.compile(r"[0-9a-f]{32}")
DOWNLOAD_WORKERS = 8


def load_ahn5_inventory():
    encoded = INVENTORY_PATH.read_bytes()
    if hashlib.sha256(encoded).hexdigest() != INVENTORY_SHA256:
        raise ReleaseError("The AHN5 reference inventory failed its pinned SHA-256.")
    rows = json.loads(encoded)
    if not isinstance(rows, list) or len(rows) != INVENTORY_COUNT:
        raise ReleaseError("Unexpected AHN5 reference inventory size.")
    names = set()
    total = 0
    for row in rows:
        if not isinstance(row, list) or len(row) != 3:
            raise ReleaseError("Invalid AHN5 reference inventory row.")
        name, size, checksum = row
        if (
            not isinstance(name, str) or not TILE_NAME.fullmatch(name) or name[8:] in names
            or type(size) is not int or not 1 <= size <= 8 * 1024 * 1024
            or not isinstance(checksum, str) or not FILE_MD5.fullmatch(checksum)
        ):
            raise ReleaseError("Invalid or duplicate AHN5 reference tile.")
        total += size
        names.add(name[8:])
    if total != INVENTORY_BYTES:
        raise ReleaseError("Unexpected aggregate AHN5 reference size.")
    return rows


def download_ahn5_tile(tile):
    name, size, checksum = tile
    if not TILE_NAME.fullmatch(name):
        raise ReleaseError("Invalid AHN5 reference filename.")
    etag = f'"{checksum}"'
    for attempt in range(4):
        try:
            # The pinned provider origin serves the public files without redirects or query parameters.
            with closing(http.client.HTTPSConnection(REFERENCE_HOST, timeout=30)) as connection:
                connection.request("GET", REFERENCE_ROOT + name, headers={"Accept-Encoding": "identity", "If-Match": etag})
                with connection.getresponse() as response:
                    if (
                        response.status != 200 or response.getheader("ETag") != etag
                        or response.getheader("Content-Length") != str(size)
                        or response.getheader("Content-Encoding", "identity").lower() != "identity"
                    ):
                        raise ReleaseError(f"Unexpected AHN5 reference response for {name} (HTTP {response.status}).")
                    data = response.read(size + 1)
            if len(data) != size or hashlib.md5(data, usedforsecurity=False).hexdigest() != checksum:
                raise ReleaseError(f"The AHN5 reference checksum failed for {name}.")
            return data
        except (OSError, http.client.HTTPException, ReleaseError) as error:
            if attempt == 3:
                if isinstance(error, ReleaseError):
                    raise
                raise ReleaseError(f"AHN5 reference download for {name} failed with {type(error).__name__}.") from None
            time.sleep(2 ** attempt)


def is_ahn5_grid(raster, shape):
    return (
        raster.driver == "GTiff" and raster.crs is not None and raster.crs.to_epsg() == REFERENCE_CRS
        and (raster.height, raster.width) == shape and raster.count == 1
        and raster.dtypes[0] == "float32" and raster.nodata == NO_DATA
        and raster.scales[0] == 1 and raster.offsets[0] == 0
    )


def validate_ahn5_archive(cleaned):
    if not is_ahn5_grid(cleaned, ARCHIVE_SHAPE) or tuple(cleaned.transform)[:6] != ARCHIVE_TRANSFORM:
        raise ReleaseError("Unexpected Mapterhorn AHN5 archive grid.")


def ahn5_tile_window(cleaned, source):
    if not is_ahn5_grid(source, REFERENCE_SHAPE) or (source.transform.a, source.transform.b, source.transform.d, source.transform.e) != (5, 0, 0, -5):
        raise ReleaseError("Unexpected native AHN5 reference grid.")
    x, y = (~cleaned.transform) @ (source.transform.c, source.transform.f)
    col, row = round(x), round(y)
    if (
        not math.isclose(x, col, rel_tol=0, abs_tol=1e-8) or not math.isclose(y, row, rel_tol=0, abs_tol=1e-8)
        or col % source.width != 0 or row % source.height != 0
        or not 0 <= col <= cleaned.width - source.width or not 0 <= row <= cleaned.height - source.height
    ):
        raise ReleaseError("An AHN5 reference tile is not aligned with the Mapterhorn archive grid.")
    return Window(col, row, source.width, source.height)


def preserved_ahn5_samples(original, archived):
    valid = ~np.ma.getmaskarray(original) & ~np.ma.getmaskarray(archived)
    source, packaged = original.data[valid].astype("float64"), archived.data[valid].astype("float64")
    valid[valid] = np.isfinite(source) & np.isfinite(packaged) & (np.abs(source - packaged) <= NORMALIZATION_TOLERANCE_METRES)
    return valid


def ahn5_window_mask(mask, samples, window):
    """Unpack the verified source mask for one native stripe."""
    rows, columns = samples.shape
    col, row = int(window.col_off), int(window.row_off)
    if (
        (window.height, window.width) != (rows, columns) or window.col_off != col or window.row_off != row
        or not 0 <= row <= mask.shape[0] - rows or not 0 <= col <= mask.shape[1] * 8 - columns
    ):
        raise ReleaseError("The AHN5 provenance mask requires an aligned source window.")
    first, last = col // 8, (col + columns + 7) // 8
    bits = np.unpackbits(mask[row:row + rows, first:last], axis=1, bitorder="little")
    start = col % 8
    return bits[:, start:start + columns].astype(np.bool_)


@contextmanager
def ahn5_reference(cleaned):
    """Yield the stripe masking callback for a verified national AHN5 archive."""
    validate_ahn5_archive(cleaned)
    tiles = load_ahn5_inventory()
    with TemporaryDirectory(prefix="elevation-ahn5-reference-") as directory:
        path = Path(directory) / "native-cells.bits"
        # A newly allocated file is zero-filled, so areas outside the original tiles have no native coverage.
        mask = np.memmap(path, mode="w+", dtype=np.uint8, shape=(cleaned.height, cleaned.width // 8))
        visited = set()
        retained = 0
        try:
            with ThreadPoolExecutor(max_workers=DOWNLOAD_WORKERS) as pool:
                for start in range(0, len(tiles), DOWNLOAD_WORKERS):
                    group = tiles[start:start + DOWNLOAD_WORKERS]
                    for data in pool.map(download_ahn5_tile, group):
                        with MemoryFile(data) as reference, reference.open() as original:
                            window = ahn5_tile_window(cleaned, original)
                            origin = int(window.col_off), int(window.row_off)
                            if origin in visited:
                                raise ReleaseError("Duplicate AHN5 reference grid tile.")
                            visited.add(origin)
                            keep = preserved_ahn5_samples(original.read(1, masked=True), cleaned.read(1, window=window, masked=True))
                            retained += np.count_nonzero(keep)
                            col, row = origin
                            mask[row:row + original.height, col // 8:(col + original.width) // 8] = np.packbits(
                                keep, axis=1, bitorder="little",
                            )
            if retained <= 0:
                raise ReleaseError("No matching native AHN5 reference cells were found.")
            yield lambda samples, window: ahn5_window_mask(mask, samples, window)
        finally:
            del mask
