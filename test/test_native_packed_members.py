"""Contract tests for verified packed exceptions in an otherwise native archive."""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "data"))
import stage_native_lerc as native
from native_packed_members import US1DB_LZW, US1DB_MD5, pack_reviewed_member
from r2_release import ReleaseError


class NativePackedMembersTests(unittest.TestCase):
    def setUp(self):
        self.archive = {"key": f"sources/us1db/{US1DB_MD5}.tar", "etag": '"source"', "size": 452936294400}
        self.ordinal = 4027
        self.record = ["us1db", self.ordinal * native.MEMBER_STRIDE, -120, 41, -119, 42,
                       10012, 10012, "source-defined", 1, 0, 0, 0, 1, 2021]
        self.receipt = {"source": "us1db", "nativeArchive": self.archive, "tiffCount": 1,
                        "projections": {}, "rasters": [[self.record, 168155302, "g30"]]}

    def read(self):
        with patch.object(native, "read_json", return_value=self.receipt):
            return native.receipt_records(None, "receipt", "us1db", self.archive, range(self.ordinal, self.ordinal+1))

    def test_packed_marker_requires_the_exact_pinned_source_and_ordinal(self):
        self.assertIs(self.read(), self.receipt)
        self.archive["key"] = "sources/us1db/different.tar"
        with self.assertRaises(ReleaseError):
            self.read()

    def test_missing_packed_member_or_unmarked_native_locator_is_rejected(self):
        self.receipt["rasters"] = []
        with self.assertRaises(ReleaseError):
            self.read()
        self.receipt["rasters"] = [[self.record, 4872]]
        with self.assertRaises(ReleaseError):
            self.read()

    def test_bad_tar_range_is_rejected_before_fetching_any_bytes(self):
        name, start, size, _ = US1DB_LZW[self.ordinal]
        with self.assertRaisesRegex(ReleaseError, "Unexpected indexed TAR member"):
            pack_reviewed_member(None, type("Archive", (), {"name": "us1db"})(), self.archive, {}, self.ordinal,
                                 [name, start + 512, size], US1DB_LZW[self.ordinal])

    def test_regular_native_receipts_retain_the_original_shape(self):
        self.ordinal = 2
        self.record[1] = self.ordinal * native.MEMBER_STRIDE
        self.receipt["rasters"] = [[self.record, 4872]]
        self.assertIs(self.read(), self.receipt)
        self.receipt["rasters"][0].append("g30")
        with self.assertRaises(ReleaseError):
            self.read()


if __name__ == "__main__":
    unittest.main()
