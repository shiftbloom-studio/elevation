"""Losslessly pack individually reviewed exceptions inside a native archive source."""
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import BoundedSemaphore

import rasterio
from rasterio.enums import Compression, MaskFlags
from rasterio.windows import Window

from import_regional import MEMBER_STRIDE, upload_window
from r2_release import ReleaseError
from regional_grid import raster_layout
from regional_sources import native_raster_release
from transfer_glo30_archive import read_existing_part


US1DB_MD5 = "250c96eca88b0fe2f64f7ff0c0dc43b5"
# File name, TAR data offset, length and SHA-256 from the independently read original.
US1DB_LZW = {
    4027: ("files/USGS_1M_11_x32y463_NV_Humboldt_2021_D21.tif", 409575326720, 269332739, "a48f2b4e8d2d20de27e89104485baa931944727faf36180eae091d01f4815278"),
    4028: ("files/USGS_1M_11_x32y456_NV_Humboldt_2021_D21.tif", 409844661248, 257077029, "5f11151f28fbf21e538cbdf52205ff7ddd593c587ff1dcad5688ba6b08a88488"),
    4031: ("files/USGS_1M_11_x31y466_NV_Humboldt_2021_D21.tif", 410226586624, 43886615, "d0378337058ef3dd468e62c3cc7cd0a527937bc73b43edd3b967949b8dd9f2b9"),
}
PACKED_ARCHIVES = {("us1db", f"sources/us1db/{US1DB_MD5}.tar"): US1DB_LZW}
CONVERSIONS = BoundedSemaphore(1)
READ_BYTES = 8 * 1024 * 1024


def packed_members_for(source, archive_info):
    return PACKED_ARCHIVES.get((source, archive_info.get("key")), {})


def pack_reviewed_member(client, archive, archive_info, entry, ordinal, row, reviewed):
    name, offset, length, checksum = reviewed
    if tuple(row) != (name, offset, length):
        raise ReleaseError(f"Unexpected indexed TAR member for {archive.name} ordinal {ordinal}.")
    with CONVERSIONS, TemporaryDirectory(prefix="native-packed-") as directory:
        root = Path(directory)
        original = root / "source.tif"
        digest = sha256()
        with original.open("wb") as target:
            for start in range(offset, offset + length, READ_BYTES):
                end = min(start + READ_BYTES, offset + length) - 1
                block, _, _ = read_existing_part(client, archive, archive_info["etag"], start, end)
                target.write(block)
                digest.update(block)
        if digest.hexdigest() != checksum:
            raise ReleaseError(f"Original member checksum differs at {archive.name}/{name}.")
        with original.open("rb") as stream:
            if stream.read(4) != b"II*\0":
                raise ReleaseError(f"Expected a classic little-endian TIFF at {archive.name}/{name}.")
        with rasterio.open(original) as raster:
            layout = raster_layout(raster, entry)
            code, projection, _, _, resolution, scale, value_offset, alpha = layout
            if (raster.driver != "GTiff" or raster.dtypes != ("float32",) or (raster.width, raster.height) != (10012, 10012)
                    or raster.count != 1 or raster.block_shapes != [(512, 512)] or raster.compression != Compression.lzw
                    or raster.tags(ns="IMAGE_STRUCTURE").get("PREDICTOR") != "3"
                    or set(raster.mask_flag_enums[0]) != {MaskFlags.nodata} or raster.nodata != -999999.0
                    or (code, resolution, scale, value_offset, alpha) != (26911, 1, 1, 0, None)
                    or (raster.transform.a, raster.transform.b, raster.transform.d, raster.transform.e) != (1, 0, 0, -1)):
                raise ReleaseError(f"Unexpected reviewed USGS TIFF geometry or sample layout at {name}.")
            window = Window(0, 0, raster.width, raster.height)
            record = upload_window(client, raster, window, layout, archive, row, ordinal * MEMBER_STRIDE,
                                   native_raster_release(entry), root / "terrain.g30", None, verify_existing=True)
        if record is None:
            raise ReleaseError(f"The reviewed USGS survey member has no valid terrain at {name}.")
        return {str(code): projection}, [*record, "g30"]
