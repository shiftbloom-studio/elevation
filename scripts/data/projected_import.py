"""Import native projected sheets from verified Mapterhorn archives."""

from contextlib import closing
import hashlib
from io import BytesIO
import json
import math
from pathlib import Path
import re
import tarfile
from tempfile import TemporaryDirectory

import rasterio
from rasterio.windows import Window

from packed_raster import FIXED_HEADER, download_archive_member, pack_blocks, put_immutable, read_remote
from r2_release import ReleaseError
from transfer_glo30_archive import BUCKET, MAX_INDEX_BYTES


MERIDIONAL_RADIUS = 6_378_137
BOUNDS_PADDING = 0.0001  # 11 m latitude for the geographic lookup envelope.
ARCHIVE_HEADER_BYTES = 16 * 1024 * 1024
MAX_RASTER_BYTES = 5_000_000_000


def archive_rows(client, archive, maximum_tiff_bytes=MAX_RASTER_BYTES):
    response = client.get_object(Bucket=BUCKET, Key=archive.index_key)
    with closing(response["Body"]) as body:
        if not 1 <= response["ContentLength"] <= MAX_INDEX_BYTES:
            raise ReleaseError(f"Invalid TIFF index size for {archive.name}.")
        encoded = body.read(MAX_INDEX_BYTES + 1)
    if hashlib.sha256(encoded).hexdigest() != response.get("Metadata", {}).get("sha256"):
        raise ReleaseError(f"TIFF index checksum failed for {archive.name}.")
    rows = json.loads(encoded)
    if not isinstance(rows, list) or len(rows) != archive.tiff_count:
        raise ReleaseError(f"Unexpected TIFF count for {archive.name}.")
    names = set()
    end = 0
    for row in rows:
        if not isinstance(row, list) or len(row) != 3:
            raise ReleaseError(f"Invalid TIFF record in {archive.name}.")
        name, offset, size = row
        if (
            not isinstance(name, str) or not re.fullmatch(r"files/[^/]+\.tiff?", name, flags=re.IGNORECASE)
            or name in names or type(offset) is not int or type(size) is not int
            or not 1 <= size <= maximum_tiff_bytes or offset < end or offset % 512 or offset + size > archive.size
        ):
            raise ReleaseError(f"Invalid or duplicate TIFF in {archive.name}.")
        names.add(name)
        end = offset + size
    return rows


def pack_sheet(source_path, output_path, entry, name):
    resolution = entry["resolution"]
    allowed_crs = entry["epsg"]
    if isinstance(allowed_crs, int):
        allowed_crs = [allowed_crs]
    with rasterio.open(source_path) as raster:
        transform = raster.transform
        epsg = raster.crs.to_epsg() if raster.crs is not None else None
        width, height = raster.width, raster.height
        if (
            raster.driver != "GTiff" or raster.count != 1 or raster.dtypes[0] not in (
                "float32", "uint8", "int8", "uint16", "int16",
            )
            or epsg not in allowed_crs
            or raster.tags().get("AREA_OR_POINT", "Area") not in ("Point", "Area")
            or min(width, height) < 1 or max(width, height) > 65_535
            or not all(math.isfinite(value) for value in (transform.c, transform.f))
            or transform.b != 0 or transform.d != 0
            or not math.isclose(transform.a, resolution, rel_tol=0, abs_tol=1e-6)
            or not math.isclose(-transform.e, resolution, rel_tol=0, abs_tol=1e-6)
            or raster.scales != (1.0,) or raster.offsets != (0.0,)
        ):
            raise ReleaseError(
                f"Unexpected native grid for {entry['source']}/{name}: "
                f"EPSG:{epsg}, {width}×{height}, {tuple(transform)[:6]}, "
                f"{raster.dtypes}, scale {raster.scales}, offset {raster.offsets}."
            )
        pack_blocks(raster, Window(0, 0, width, height), output_path, horizontal_epsg=epsg)


def sheet_metadata(archive, row):
    _, offset, size = row
    return {"format": "g30d", "source-archive": archive.md5, "source-offset": str(offset), "source-size": str(size)}


def import_sheet(client, archive, entry, ordinal, row, raster_prefix):
    name, offset, size = row
    key = f"{raster_prefix}{archive.name}/{ordinal}.g30"
    metadata = sheet_metadata(archive, row)
    previous = read_remote(client.head_object, key)
    if previous is not None:
        if previous.get("Metadata") != metadata or not FIXED_HEADER.size <= previous["ContentLength"] <= MAX_RASTER_BYTES:
            raise ReleaseError(f"An incompatible object already exists at {key}.")
        return False

    with TemporaryDirectory(prefix=f"elevation-{archive.name}-") as directory:
        source_path = Path(directory) / "sheet.tif"
        output_path = Path(directory) / "sheet.g30"
        download_archive_member(client, archive, name, offset, size, source_path)
        pack_sheet(source_path, output_path, entry, name)
        with output_path.open("rb") as content:
            digest = hashlib.file_digest(content, "md5").digest()
            content.seek(0)
            put_immutable(client, key, content, output_path.stat().st_size, digest, "application/octet-stream", metadata)
    return True


def archive_bounds(client, archive):
    length = min(ARCHIVE_HEADER_BYTES, archive.size)
    response = client.get_object(Bucket=BUCKET, Key=archive.key, Range=f"bytes=0-{length - 1}")
    with closing(response["Body"]) as body:
        if response.get("ContentRange") != f"bytes 0-{length - 1}/{archive.size}":
            raise ReleaseError(f"Unexpected TAR header response for {archive.name}.")
        prefix = body.read(length)
    with tarfile.open(fileobj=BytesIO(prefix), mode="r:") as source:
        for member in source:
            if member.name == "bounds.csv" and member.isreg():
                if member.offset_data + member.size <= len(prefix):
                    return source.extractfile(member).read()
                response = client.get_object(
                    Bucket=BUCKET, Key=archive.key, Range=f"bytes={member.offset_data}-{member.offset_data + member.size - 1}",
                )
                with closing(response["Body"]) as body:
                    return body.read(member.size)
            if member.name.startswith("files/"):
                break
    raise ReleaseError(f"Missing bounds.csv in the original {archive.name} archive.")


def geographic_bounds(row):
    left, bottom, right, top = (float(row[field]) for field in ("left", "bottom", "right", "top"))
    if not all(math.isfinite(value) for value in (left, bottom, right, top)) or not left < right or not bottom < top:
        raise ReleaseError("Invalid source raster bounds.")
    west, east = [math.degrees(x / MERIDIONAL_RADIUS) for x in (left, right)]
    south, north = [math.degrees(math.atan(math.sinh(y / MERIDIONAL_RADIUS))) for y in (bottom, top)]
    return [round(v, 8) for v in (west - BOUNDS_PADDING, south - BOUNDS_PADDING, east + BOUNDS_PADDING, north + BOUNDS_PADDING)]
