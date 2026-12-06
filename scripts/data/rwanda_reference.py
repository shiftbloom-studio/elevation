"""Verify which cleaned Rwanda DEM cells retain their original survey values."""

from contextlib import contextmanager, closing
import hashlib
import http.client
import json
import math
from pathlib import Path
from tempfile import TemporaryDirectory
import time
from urllib.parse import urlsplit

import numpy as np
import rasterio
from rasterio.enums import ColorInterp
from rasterio.windows import Window

from r2_release import ReleaseError


REFERENCE_ID = "00d5add9be37e465398b081683c3ec03"
REFERENCE_CATALOGUE = "geohub.data.undp.org"
REFERENCE_HOST = "undpgeohub.blob.core.windows.net"
REFERENCE_PATH = (
    "/userdata/a85516c81c0b78d3e89d3f00099b8b15/datasets/"
    "Dem_Rwanda_10m_allt_20230921150153.tif/Dem_Rwanda_10m_allt_20230921150153_band1.tif"
)
REFERENCE_BYTES = 214_029_603
REFERENCE_ETAG = '"0x8DBBAB4F87A51DE"'
REFERENCE_SHA256 = "c35ae8fa0a06344f0080dbc80db9569ce684be2b0d4fac3cbcd252517dbb30d3"
REFERENCE_COL_ROW = (1_353, 13)
METADATA_LIMIT = 256 * 1024
RANGE_BYTES = 8 * 1024 * 1024


@contextmanager
def request(host, method, path, headers):
    # http.client keeps the selected host and does not follow redirects.
    try:
        with closing(http.client.HTTPSConnection(host, timeout=30)) as connection:
            connection.request(method, path, headers={"Accept-Encoding": "identity", **headers})
            with connection.getresponse() as response:
                yield response
    except (OSError, http.client.HTTPException) as error:
        raise ReleaseError(f"Rwanda reference request failed with {type(error).__name__}.") from None


def reference_target():
    with request(REFERENCE_CATALOGUE, "GET", f"/api/datasets/{REFERENCE_ID}", {"Accept": "application/json"}) as response:
        if response.status != 200:
            raise ReleaseError(f"UNDP GeoHub returned HTTP {response.status} for the Rwanda reference metadata.")
        data = response.read(METADATA_LIMIT + 1)
    if not 1 <= len(data) <= METADATA_LIMIT:
        raise ReleaseError("Unexpected Rwanda reference metadata size.")
    try:
        properties = json.loads(data)["properties"]
        url = properties["url"]
        if (
            properties["id"] != REFERENCE_ID or not isinstance(url, str)
            or not url.isascii() or not url.isprintable() or " " in url or len(url) > 2_048
        ):
            raise ValueError
        parts = urlsplit(url)
        if (
            parts.scheme != "https" or parts.netloc != REFERENCE_HOST or parts.path != REFERENCE_PATH
            or not parts.query or parts.fragment
        ):
            raise ValueError
    except (KeyError, TypeError, ValueError, RecursionError):
        raise ReleaseError("UNDP GeoHub returned an unexpected Rwanda reference URL.") from None
    return f"{parts.path}?{parts.query}"


def reference_range(target, start, end):
    length = end - start + 1
    interval = f"bytes {start}-{end}/{REFERENCE_BYTES}"
    headers = {"Range": f"bytes={start}-{end}", "If-Match": REFERENCE_ETAG}
    for attempt in range(4):
        try:
            with request(REFERENCE_HOST, "GET", target, headers) as response:
                if (
                    response.status != 206 or response.getheader("ETag") != REFERENCE_ETAG
                    or response.getheader("Content-Range") != interval
                    or response.getheader("Content-Length") != str(length)
                    or response.getheader("Content-Encoding", "identity").lower() != "identity"
                ):
                    raise ReleaseError(f"Unexpected Rwanda reference byte range (HTTP {response.status}).")
                data = response.read(length + 1)
            if len(data) != length:
                raise ReleaseError("Incomplete Rwanda reference byte range.")
            return data
        except ReleaseError:
            if attempt == 3:
                raise
            time.sleep(2 ** attempt)


@contextmanager
def rwanda_reference():
    """Download and authenticate the original UNDP GeoHub raster in a temporary directory."""
    target = reference_target()
    with request(REFERENCE_HOST, "HEAD", target, {"If-Match": REFERENCE_ETAG}) as response:
        if (
            response.status != 200 or response.getheader("ETag") != REFERENCE_ETAG
            or response.getheader("Content-Length") != str(REFERENCE_BYTES)
        ):
            raise ReleaseError("UNDP's Rwanda reference does not match the pinned object.")

    with TemporaryDirectory(prefix="elevation-rwanda-reference-") as directory:
        path = Path(directory) / "original.tif"
        digest = hashlib.sha256()
        with path.open("wb") as file:
            for start in range(0, REFERENCE_BYTES, RANGE_BYTES):
                data = reference_range(target, start, min(start + RANGE_BYTES, REFERENCE_BYTES) - 1)
                digest.update(data)
                file.write(data)
        if digest.hexdigest() != REFERENCE_SHA256:
            raise ReleaseError("The original Rwanda reference failed its pinned SHA-256.")
        with rasterio.open(path) as original:
            yield original


def validate_rwanda_alignment(cleaned, original):
    """Return the original grid's (column, row) origin in the cleaned grid."""
    if (
        cleaned.crs is None or cleaned.crs.to_epsg() != 3857 or original.crs != cleaned.crs
        or (cleaned.width, cleaned.height, cleaned.count) != (22_962, 20_064, 2)
        or (original.width, original.height, original.count) != (21_517, 19_992, 1)
        or cleaned.dtypes[0] != "float32" or original.dtypes[0] != "uint16"
        or cleaned.colorinterp[1] != ColorInterp.alpha
        or cleaned.nodatavals[0] != 0 or original.nodatavals[0] != 0
        or cleaned.scales[0] != 1 or original.scales[0] != 1
        or cleaned.offsets[0] != 0 or original.offsets[0] != 0
    ):
        raise ReleaseError("Unexpected Rwanda raster format.")
    source, target = original.transform, cleaned.transform
    if (
        source.b != 0 or source.d != 0 or target.b != 0 or target.d != 0
        or target.a <= 0 or target.e >= 0
        or not math.isclose(source.a, target.a, rel_tol=0, abs_tol=1e-10)
        or not math.isclose(source.e, target.e, rel_tol=0, abs_tol=1e-10)
    ):
        raise ReleaseError("The Rwanda rasters do not use the same grid spacing.")
    observed = (~target) * (source.c, source.f)
    if not all(math.isclose(actual, expected, rel_tol=0, abs_tol=1e-6) for actual, expected in zip(observed, REFERENCE_COL_ROW)):
        raise ReleaseError("The original Rwanda raster is not aligned with the cleaned raster.")
    return REFERENCE_COL_ROW


def rwanda_window_mask(cleaned_samples, original, window, offset):
    """Keep only original valid uint16 values equal to the cleaned Float32 samples.

    Pass cleaned samples with the source NoData and alpha mask already applied.
    """
    rows, columns = cleaned_samples.shape
    if (window.height, window.width) != (rows, columns) or (
        window.col_off != int(window.col_off) or window.row_off != int(window.row_off)
    ):
        raise ReleaseError("The Rwanda provenance mask requires an aligned source window.")
    window_left = int(window.col_off) - offset[0]
    window_top = int(window.row_off) - offset[1]
    left, top = max(0, window_left), max(0, window_top)
    right, bottom = min(original.width, window_left + columns), min(original.height, window_top + rows)
    keep = np.zeros(cleaned_samples.shape, dtype=np.bool_)
    if left < right and top < bottom:
        reference = original.read(1, window=Window(left, top, right - left, bottom - top), masked=True)
        target = np.s_[top - window_top:bottom - window_top, left - window_left:right - window_left]
        keep[target] = ~np.ma.getmaskarray(reference) & (reference.data == cleaned_samples[target])
    return keep
