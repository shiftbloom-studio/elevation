"""Recovery release gates for the two-level regional Worker index."""
import base64
import hashlib
import io
import json
import unittest

from r2_release import ReleaseError
from stage_regional_index import verify_children


class Bucket:
    def __init__(self, parents, keys):
        self.parents = parents
        self.keys = keys

    def get_paginator(self, operation):
        assert operation == "list_objects_v2"
        return self

    def paginate(self, *, Prefix, Bucket):
        return [{"Contents": [{"Key": Prefix + key} for key in self.keys]}]

    def get_object(self, *, Key, Bucket):
        data = json.dumps(self.parents[Key.split("/index/")[1]], separators=(",", ":")).encode("ascii")
        return {"ContentLength": len(data), "ETag": f'"{hashlib.md5(data).hexdigest()}"', "Body": io.BytesIO(data)}


class RegionalIndexChildInventoryTests(unittest.TestCase):
    def setUp(self):
        bitmap = bytearray(13)
        bitmap[0] = 1
        bitmap[12] = 1 << 3  # (9, 9)
        self.parents = {"47/8.json": {"children": base64.b64encode(bitmap).decode()},
                        "48/8.json": {"rasters": [["source", 1]]}}
        self.keys = ["47/8.json", "47/8/0/0.json", "47/8/9/9.json", "48/8.json"]

    def verify(self):
        verify_children(Bucket(self.parents, self.keys), "mapterhorn-regional-test", [(47, 8), (48, 8)])

    def test_exact_children_and_direct_parent(self):
        self.verify()

    def test_rejects_missing_child_even_if_another_key_replaces_it(self):
        self.keys[2] = "47/8/9/8.json"
        with self.assertRaisesRegex(ReleaseError, "Missing or unexpected child"):
            self.verify()

    def test_rejects_orphaned_child_under_direct_index(self):
        self.keys.append("48/8/3/4.json")
        with self.assertRaisesRegex(ReleaseError, "orphaned child"):
            self.verify()

    def test_rejects_unused_bits_in_child_bitmap(self):
        self.parents["47/8.json"]["children"] = base64.b64encode(bytes(12) + bytes([128])).decode()
        with self.assertRaisesRegex(ReleaseError, "Invalid child bitmap"):
            self.verify()


if __name__ == "__main__":
    unittest.main()
