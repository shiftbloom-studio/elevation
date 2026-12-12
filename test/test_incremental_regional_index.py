"""The incremental release must give the same immutable bytes as full bin compilation."""
import base64
import hashlib
import io
import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from botocore.exceptions import ClientError
from botocore.session import Session

import stage_regional_index as stage
from r2_release import ReleaseError
from regional_index import encode_json, publish_bin


def etag(data):
    return '"' + hashlib.md5(data).hexdigest() + '"'


def fail(status):
    return ClientError({"Error": {"Code": str(status)}, "ResponseMetadata": {"HTTPStatusCode": status}}, "Object")


class Bucket:
    def __init__(self):
        self.items = {}
        self.copies = []
        self.meta = SimpleNamespace(events=SimpleNamespace(register=lambda *args, **kwargs: None))

    def get_paginator(self, operation):
        assert operation == "list_objects_v2"
        return self

    def paginate(self, *, Bucket, Prefix):
        return [{"Contents": [{"Key": key, "Size": len(data), "ETag": etag(data)}
                              for key, data in list(self.items.items()) if key.startswith(Prefix)]}]

    def head_object(self, *, Bucket, Key):
        if Key not in self.items:
            raise fail(404)
        return {"ETag": etag(self.items[Key]), "ContentLength": len(self.items[Key])}

    def get_object(self, *, Bucket, Key):
        return {**self.head_object(Bucket=Bucket, Key=Key), "Body": io.BytesIO(self.items[Key])}

    def put_object(self, *, Bucket, Key, Body, ContentMD5, IfNoneMatch, **kwargs):
        assert IfNoneMatch == "*"
        assert base64.b64decode(ContentMD5) == hashlib.md5(Body).digest()
        if Key in self.items:
            raise fail(412)
        self.items[Key] = Body
        return {"ETag": etag(Body)}

    def copy_object(self, *, Bucket, Key, CopySource, CopySourceIfMatch):
        source = self.items[CopySource["Key"]]
        if Key in self.items or CopySourceIfMatch != etag(source):
            raise fail(412)
        self.copies.append(Key)
        self.items[Key] = source
        return {"CopyObjectResult": {"ETag": etag(source)}}


class IncrementalIndexTests(unittest.TestCase):
    def setUp(self):
        self.old = {"id": "aa", "resolution": 1}
        self.new = {"id": "bb", "resolution": 1}
        self.base = "mapterhorn-regional-v31"
        self.next = "mapterhorn-regional-v32"
        self.compiler = stage.current_compiler()

    def build(self, reuse, bad_target=False, striped=False):
        client = Bucket()
        bins = {}
        for (lat, lon), count in { (40, 0): 751, (41, 0): 1, (42, 0): 2 }.items():
            records = [["aa", i, lon + .02, lat + .02, lon + .03, lat + .03, 1, 1] for i in range(count)]
            key = f"old/{lat}/{lon}.json"
            client.items[key] = encode_json({"rasters": records})
            bins[lat, lon] = [(self.old, [1], key)]
            publish_bin(client, self.base, (lat, lon), bins[lat, lon])
        client.items['new.json'] = encode_json({"rasters": [["bb", 1, .2, 42.2, .3, 42.3, 1, 1]]})
        bins[42, 0].append((self.new, [1], 'new.json'))
        active = {"sourceIds": ["aa"], "layers": [self.old], "resolutionBasis": "ground-v1"}
        manifest = {"sourceIds": ["aa", "bb"], "resolutionBasis": "ground-v1"}
        plan = {"release": self.next, "previousRelease": self.base, "indexes": "bb", "sources": "aa,bb",
                "nativeSources": "bb", "previousIndexCompiler": self.compiler if reuse else {}}
        if bad_target:
            client.items[self.next + "/index/40/0.json"] = b"unrelated"
        def verified(_client, release, *args, **kwargs):
            return active if release == self.base else json.loads(client.items[release + "/manifest.json"])
        with patch.object(stage, "load_descriptors", return_value=(bins, dict(manifest))), patch.object(stage, "verify_region", side_effect=verified):
            entries = {"aa": {}, "bb": {}}
            if striped:
                checkpoint = self.next + "/build-index-v1/"
                stage.assemble_index(client, plan, entries, stripe=1)
                self.assertEqual([key for key in client.items if key.startswith(checkpoint)], [checkpoint + "1.json"])
                partial = dict(client.items)
                stage.assemble_index(client, plan, entries, stripe=1)
                self.assertEqual(client.items, partial)
                stage.assemble_index(client, plan, entries, stripe=0)
                self.assertEqual({key for key in client.items if key.startswith(checkpoint)},
                                 {checkpoint + str(i) + ".json" for i in range(3)})
                self.assertNotIn(self.next + "/manifest.json", client.items)
            stage.assemble_index(client, plan, entries)
        return client

    def test_exact_equivalence_for_direct_subdivided_and_changed_degrees(self):
        full, fast = self.build(False), self.build(True)
        self.assertEqual(full.items, fast.items)
        self.assertEqual(set(fast.copies), {self.next + "/index/" + k for k in ("40/0.json", "40/0/0/0.json", "41/0.json")})
        self.assertFalse(full.copies)

    def test_disjoint_retriable_stages_produce_the_same_bytes_after_full_validation(self):
        with patch.object(stage, "DEGREES_PER_BATCH", 1):
            serial = self.build(True)
            parallel = self.build(True, striped=True)
        self.assertEqual(serial.items, parallel.items)
        self.assertCountEqual(serial.copies, parallel.copies)

    def test_only_the_reviewed_validation_change_can_reuse_a_different_module(self):
        before = {**self.compiler, "regional_index.py": "37b099f39f981dab984c9808b84fd98ee2e1277f64a59fad4934993691d6768c"}
        after = {**before, "regional_index.py": "56c232ca414703225a94be30107ad66ea680437218a191caa53687095d4fdba6"}
        self.assertTrue(stage.compiler_matches(before, after))
        for name in stage.COMPILER_FILES:
            self.assertFalse(stage.compiler_matches(before, {**after, name: "unreviewed"}))
        self.assertFalse(stage.compiler_matches(after, before))

    def test_preexisting_conflict_cannot_be_overwritten(self):
        with self.assertRaisesRegex(ReleaseError, "Unexpected existing index"):
            self.build(True, bad_target=True)

    def test_raced_copy_requires_matching_existing_destination(self):
        bucket = Bucket()
        bucket.items[self.base + '/index/1/1.json'] = source = b"verified"
        destination = self.next + '/index/1/1.json'
        signature = ('1/1.json', (etag(source), len(source)))
        bucket.items[destination] = source
        stage.copy_index(bucket, self.base, self.next, signature)
        bucket.items[destination] = b"different"
        with self.assertRaisesRegex(ReleaseError, "Conflicting"):
            stage.copy_index(bucket, self.base, self.next, signature)

    def test_throttled_conditional_copy_resumes_without_overwriting_or_retrying_permanent_errors(self):
        client = Bucket()
        data = b"immutable index bytes"
        source = self.base + "/index/1/1.json"
        destination = self.next + "/index/1/1.json"
        client.items[source] = data
        signature = ("1/1.json", (etag(data), len(data)))
        real_copy = client.copy_object
        # Some S3-compatible CopyObject errors are embedded in an HTTP 200 response.
        throttle = ClientError({"Error": {"Code": "ServiceUnavailable"},
                                "ResponseMetadata": {"HTTPStatusCode": 200}}, "CopyObject")
        args_seen = []
        def delayed_copy(**kwargs):
            args_seen.append(kwargs)
            if len(args_seen) == 1:
                raise throttle
            return real_copy(**kwargs)
        with patch.object(stage, "sleep") as pause, patch.object(client, "copy_object", side_effect=delayed_copy):
            stage.copy_index(client, self.base, self.next, signature)
            pause.assert_called_once()
        self.assertEqual(args_seen[0], args_seen[1])
        self.assertEqual(client.items[destination], data)
        with patch.object(stage, "sleep") as pause, patch.object(client, "copy_object", side_effect=throttle) as copies:
            stage.copy_index(client, self.base, self.next, signature)
            self.assertEqual(copies.call_count, 1)
            pause.assert_not_called()
            client.items[destination] = b"unknown contents"
            with self.assertRaisesRegex(ReleaseError, "Conflicting"):
                stage.copy_index(client, self.base, self.next, signature)
            pause.assert_not_called()
            del client.items[destination]
            with self.assertRaises(ClientError):
                stage.copy_index(client, self.base, self.next, signature)
            self.assertEqual(pause.call_count, 2)
        refused = ClientError({"Error": {"Code": "ServiceUnavailable"},
                               "ResponseMetadata": {"HTTPStatusCode": 403}}, "CopyObject")
        for permanent in (fail(403), refused):
            with patch.object(stage, "sleep") as pause, patch.object(client, "copy_object", side_effect=permanent):
                with self.assertRaises(ClientError):
                    stage.copy_index(client, self.base, self.next, signature)
                pause.assert_not_called()

    def test_both_r2_conditions_are_present_on_the_signed_wire_request(self):
        client = Session().create_client("s3", region_name="auto", endpoint_url="https://unused.invalid",
                                         aws_access_key_id="unit-test", aws_secret_access_key="unit-test")
        client.meta.events.register("before-call.s3.CopyObject", stage.add_copy_condition)
        class Captured(Exception):
            pass
        signature = '"00000000000000000000000000000000"'
        def inspect(request, **kwargs):
            self.assertEqual(request.headers["cf-copy-destination-if-none-match"], b"*")
            self.assertEqual(request.headers["x-amz-copy-source-if-match"].decode(), signature)
            self.assertIn(b"cf-copy-destination-if-none-match", request.headers["Authorization"])
            raise Captured
        client.meta.events.register("before-send.s3.CopyObject", inspect)
        with self.assertRaises(Captured):
            stage.copy_index(client, self.base, self.next, ('1/1.json', (signature, 1)))
