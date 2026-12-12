import base64
from contextlib import redirect_stdout
import hashlib
import io
import json
import threading
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from botocore.exceptions import ClientError
from import_regional import compact_json
from r2_release import ReleaseError
import stage_native_lerc as native


class ShardStore:
    """One full 179-checkpoint metropolitan France shard with honest R2 checksums."""

    def __init__(self):
        self.entry = dict(source="frrgealti1metro", tiffCount=547519, size=414477957120,
                          md5="ceabdb4a4305454446904c399f0941a2")
        source = self.entry["source"]
        self.archive = dict(key="archive", etag='"test"', size=self.entry["size"])
        release = native.native_raster_release(self.entry)
        self.root = f"{release}/shards/native-v1/0-of-48/"
        self.final = f"{release}/shards/0-of-48.json"
        self.payloads, self.listed = {}, []
        self.puts = []
        self.lock = threading.Lock()
        self.active = self.peak = 0
        self.bad_etag = None
        ordinals = native.shard_ordinals(self.entry, 0, 48)
        baseline = []
        projections = {}
        for i, start in enumerate(range(0, len(ordinals), 64)):
            group = ordinals[start:start + 64]
            definitions = {str(i % 3): f"projection-{i % 3}"}
            projections.update(definitions)
            rows = [[[source, j * native.MEMBER_STRIDE, 0, 0, 1, 1, 1000, 1000,
                      "source-defined", 1, 0, 0, 0, 1], 128] for j in group]
            baseline.extend(rows)
            key = self.root + f"{i}.json"
            self.listed.append(key)
            self.payloads[key] = compact_json(dict(source=source, nativeArchive=self.archive,
                                                   tiffCount=len(group), projections=definitions, rasters=rows))
        self.expected = compact_json(dict(source=source, nativeArchive=self.archive, tiffCount=len(ordinals),
                                          projections=projections, rasters=baseline))

    def get_object(self, *, Bucket, Key):
        with self.lock:
            self.active += 1
            self.peak = max(self.peak, self.active)
        try:
            if Key not in self.payloads:
                raise ClientError({"Error": {"Code": "NoSuchKey"}, "ResponseMetadata": {"HTTPStatusCode": 404}}, "GetObject")
            if Key.startswith(self.root):
                time.sleep(.001 * (1 + int(Key.rsplit("/", 1)[1][:-5]) % 3))
            data = self.payloads[Key]
            digest = "wrong" if Key == self.bad_etag else hashlib.md5(data).hexdigest()
            return dict(Body=io.BytesIO(data), ContentLength=len(data), ETag=f'"{digest}"')
        finally:
            with self.lock:
                self.active -= 1

    def put_object(self, **args):
        data = args["Body"]
        digest = hashlib.md5(data)
        assert args["IfNoneMatch"] == "*" and len(data) == args["ContentLength"]
        assert args["ContentMD5"] == base64.b64encode(digest.digest()).decode()
        self.puts.append(args["Key"])
        self.payloads[args["Key"]] = data
        return {"ETag": f'"{digest.hexdigest()}"'}

    def get_paginator(self, operation):
        assert operation == "list_objects_v2"
        return self

    def paginate(self, *, Bucket, Prefix):
        assert Prefix == self.root
        return [{"Contents": [{"Key": key} for key in self.listed]}]

    def consolidate(self):
        with patch.object(native, "verified_native_archive", return_value=(SimpleNamespace(name=self.entry["source"]), self.archive)), redirect_stdout(io.StringIO()):
            native.stage_native_shard(self, self.entry, 0, 48, first=178, stop=179)


class NativeCheckpointMergeTest(unittest.TestCase):
    def test_exact_canonical_object_and_genuine_concurrency(self):
        store = ShardStore()
        store.consolidate()
        self.assertEqual(len(store.listed), 179)
        self.assertEqual(store.peak, 8)
        self.assertEqual(store.puts, [store.final])
        self.assertEqual(store.payloads[store.final], store.expected)
        store.consolidate()
        self.assertEqual(store.puts, [store.final])

    def test_missing_corrupt_or_conflicting_checkpoint_withholds_canonical_shard(self):
        for fault in ("missing", "corrupt", "projection", "duplicate"):
            with self.subTest(fault=fault):
                store = ShardStore()
                key = store.listed[11]
                if fault == "missing":
                    del store.payloads[key]
                elif fault == "corrupt":
                    store.bad_etag = key
                else:
                    doc = json.loads(store.payloads[key])
                    if fault == "projection":
                        doc["projections"]["2"] = "another-datum"
                    else:
                        doc["rasters"][1] = doc["rasters"][0]
                    store.payloads[key] = compact_json(doc)
                with self.assertRaises(ReleaseError):
                    store.consolidate()
                self.assertEqual(store.puts, [])
