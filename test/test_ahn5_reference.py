import hashlib
import unittest
from unittest.mock import patch, MagicMock

import numpy as np
from rasterio import Affine
from rasterio.io import MemoryFile
from rasterio.windows import Window

import ahn5_reference as ahn5


def tiff(values, transform):
    with MemoryFile() as file:
        rows, columns = values.shape
        with file.open(
            driver="GTiff", width=columns, height=rows, count=1, dtype="float32",
            crs="EPSG:7415", transform=transform, nodata=ahn5.NO_DATA,
        ) as raster:
            raster.write(values.astype("float32"), 1)
        return file.read()


class Ahn5ReferenceTests(unittest.TestCase):
    def test_inventory_has_the_exact_pinned_original_objects(self):
        inventory = ahn5.load_ahn5_inventory()
        self.assertEqual(len(inventory), 973)
        self.assertEqual(sum(tile[1] for tile in inventory), 2_828_142_998)

    def test_mask_preserves_measured_cells_and_drops_filled_or_changed_cells(self):
        transform = Affine(*ahn5.ARCHIVE_TRANSFORM)
        native = np.full((4, 8), ahn5.NO_DATA, dtype="float32")
        native[0, :4] = [10, ahn5.NO_DATA, 18, 19]
        native[1, 0] = 0  # Zero is a valid AHN5 height.
        packaged = np.zeros((8, 16), dtype="float32")
        packaged[4, 8:12] = [10.0019, 15, 18.0022, ahn5.NO_DATA]
        original = tiff(native, transform @ Affine.translation(8, 4))

        with (
            patch.multiple(ahn5, ARCHIVE_SHAPE=(8, 16), REFERENCE_SHAPE=(4, 8)),
            patch.object(ahn5, "load_ahn5_inventory", return_value=[["2023_M5_01DZ1.TIF", 1, "computed"]]),
            patch.object(ahn5, "download_ahn5_tile", return_value=original),
            MemoryFile(tiff(packaged, transform)) as prepared,
            prepared.open() as raster,
            ahn5.ahn5_reference(raster) as keep,
        ):
            window = Window(7, 4, 6, 2)  # Cross an unaligned byte boundary.
            actual = keep(raster.read(1, window=window), window)
            self.assertEqual(np.argwhere(actual).tolist(), [[0, 1], [1, 1]])
            disjoint = Window(0, 0, 8, 4)
            self.assertFalse(keep(raster.read(1, window=disjoint), disjoint).any())

    def test_misaligned_reference_tile_is_rejected(self):
        transform = Affine(*ahn5.ARCHIVE_TRANSFORM)
        native = np.ones((4, 8), dtype="float32")
        packaged = np.ones((8, 16), dtype="float32")
        with (
            patch.object(ahn5, "REFERENCE_SHAPE", (4, 8)),
            MemoryFile(tiff(native, transform @ Affine.translation(8.5, 4))) as original,
            MemoryFile(tiff(packaged, transform)) as prepared,
            original.open() as source,
            prepared.open() as raster,
        ):
            with self.assertRaisesRegex(ahn5.ReleaseError, "not aligned"):
                ahn5.ahn5_tile_window(raster, source)

    def test_download_accepts_pinned_bytes_and_rejects_mismatched_contents(self):
        name, data = "2023_M5_01DZ1.TIF", b"native raster"
        size = len(data)
        digest = hashlib.md5(data, usedforsecurity=False).hexdigest()
        headers = {"ETag": f'"{digest}"', "Content-Length": str(size), "Content-Encoding": "identity"}
        response = MagicMock(status=200)
        response.__enter__.return_value = response
        response.getheader.side_effect = headers.get
        response.read.return_value = data
        connection = MagicMock()
        connection.getresponse.return_value = response
        with patch.object(ahn5.http.client, "HTTPSConnection", return_value=connection) as dial, patch.object(ahn5.time, "sleep"):
            self.assertEqual(ahn5.download_ahn5_tile((name, size, digest)), data)
            dial.assert_called_with(ahn5.REFERENCE_HOST, timeout=30)
            connection.request.assert_called_with("GET", ahn5.REFERENCE_ROOT + name, headers={
                "Accept-Encoding": "identity", "If-Match": f'"{digest}"',
            })
            response.read.return_value = b"x" * size
            with self.assertRaisesRegex(ahn5.ReleaseError, "checksum failed"):
                ahn5.download_ahn5_tile((name, size, digest))


if __name__ == "__main__":
    unittest.main()
