from datetime import datetime, timedelta, timezone
import hashlib
import io
import json
import tarfile
import unittest
from unittest.mock import patch

from botocore.exceptions import ClientError
import transfer_regional_batch as batch
from transfer_glo30_archive import Archive, TransferError, md5


def error(status):
    return ClientError({"Error": {"Code": str(status)}, "ResponseMetadata": {"HTTPStatusCode": status}}, "FakeR2")


def quoted(data):
    return f'"{md5(data).hexdigest()}"'


class FakeR2:
    def __init__(self):
        self.objects = {}
        self.parts = {}
        self.ids = ["original"]
        self.writes = []
        self.modified = {}
        self.new_uploads = 0
        self.completions = 0
        self.fail_key = None
        self.active_metadata = {}

    def get_paginator(self, operation):
        class Pages:
            def paginate(_, **args):
                if operation == "list_objects_v2":
                    return [{"Contents": [{"Key": key} for key in self.objects if key.startswith(args["Prefix"])]}]
                if operation == "list_multipart_uploads":
                    return [{"Uploads": [{"Key": args["Prefix"], "UploadId": uid} for uid in self.ids]}]
                if operation == "list_parts":
                    return [{"Parts": [{"PartNumber": n, "ETag": quoted(data), "Size": len(data)}
                                       for n, data in self.parts.items()]}]
                raise AssertionError(operation)
        return Pages()

    def head_object(self, *, Key, **args):
        if Key not in self.objects:
            raise error(404)
        data, etag, metadata = self.objects[Key]
        return {"ContentLength": len(data), "ETag": etag, "Metadata": metadata,
                "LastModified": self.modified.get(Key, datetime.now(timezone.utc))}

    def get_object(self, *, Key, IfMatch=None, **args):
        head = self.head_object(Key=Key)
        if IfMatch and IfMatch != head["ETag"]:
            raise error(412)
        data = self.objects[Key][0]
        if "Range" in args:
            start, end = map(int, args["Range"].removeprefix("bytes=").split("-"))
            head["ContentRange"] = f"bytes {start}-{end}/{len(data)}"
            data = data[start:end + 1]
            head["ContentLength"] = len(data)
        return {**head, "Body": io.BytesIO(data)}

    def put_object(self, *, Key, Body, IfNoneMatch=None, IfMatch=None, Metadata=None, **args):
        assert bool(IfMatch) != bool(IfNoneMatch)
        if self.fail_key and self.fail_key in Key:
            raise RuntimeError("Injected interruption")
        if IfMatch and (Key not in self.objects or self.objects[Key][1] != IfMatch) or IfNoneMatch and Key in self.objects:
            raise error(412)
        self.modified[Key] = datetime.now(timezone.utc)
        self.objects[Key] = (Body, quoted(Body), Metadata or {})
        return {"ETag": quoted(Body)}

    def create_multipart_upload(self, **args):
        self.new_uploads += 1
        self.ids.append("new")
        self.active_metadata = args["Metadata"]
        return {"UploadId": "new"}

    def upload_part(self, *, PartNumber, Body, **args):
        assert args["UploadId"] in self.ids
        self.parts[PartNumber] = Body
        self.writes.append(PartNumber)
        return {"ETag": quoted(Body)}

    def complete_multipart_upload(self, *, Key, MultipartUpload, IfNoneMatch, **args):
        assert IfNoneMatch == "*"
        if Key in self.objects:
            raise error(412)
        self.completions += 1
        order = MultipartUpload["Parts"]
        for part in order:
            assert part["ETag"] == quoted(self.parts[part["PartNumber"]])
        data = b"".join(self.parts[p["PartNumber"]] for p in order)
        etag = f'"{md5(b"".join(bytes.fromhex(p["ETag"][1:-1]) for p in order)).hexdigest()}-{len(order)}"'
        self.objects[Key] = (data, etag, self.active_metadata)
        self.ids.clear()
        self.parts.clear()
        return {"ETag": etag}


def fixture(duplicate=False):
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w", format=tarfile.PAX_FORMAT) as tar:
        for i in range(3):
            name = "files/" + ("x" * 140 if i == 1 else "cell") + str(i if not duplicate else 0) + ".tif"
            data = bytes([i + 1]) * (3000 + i * 19)
            member = tarfile.TarInfo(name)
            member.size = len(data)
            tar.addfile(member, io.BytesIO(data))
    data = output.getvalue()
    spec = Archive("test", len(data), md5(data).hexdigest(), 3, '"pinned"', sha256=hashlib.sha256(data).hexdigest())
    return spec, data


class RegionalTransferTests(unittest.TestCase):
    def setUp(self):
        self.archive, self.data = fixture()
        self.s3 = FakeR2()
        self.s3.active_metadata = self.archive.object_metadata
        self.reads = []

    def advance(self, groups=1, initialize=False, *, minimum_start_group=0, through_group=None):
        def read(archive, start, end):
            self.assertEqual(self.archive, archive)
            self.reads.append(start)
            return self.data[start:end + 1]
        with patch.object(batch, "source_range", read):
            return batch.run_batch(self.s3, self.archive, 512, groups, 2, initialize,
                                   minimum_start_group=minimum_start_group, through_group=through_group)

    def test_absolute_end_is_idempotent_and_requires_durable_progress(self):
        with self.assertRaisesRegex(TransferError, "saved part 4/40, short"):
            self.advance(through_group=2)
        self.assertFalse(self.advance(through_group=2))
        self.reads.clear()
        self.assertFalse(self.advance(through_group=2))
        self.assertFalse(self.reads)
        self.assertFalse(self.advance(groups=7, through_group=3))
        self.assertEqual(len(self.reads), 4)

    def test_scheduled_batch_requires_previous_durable_checkpoint(self):
        self.assertFalse(self.advance())
        self.reads.clear()
        with self.assertRaisesRegex(TransferError, "at part 4, behind the required starting part 8"):
            self.advance(minimum_start_group=2)
        self.assertEqual(self.reads, [])
        self.assertFalse(self.advance(minimum_start_group=1))
        self.assertEqual(min(self.reads), 4 * 512)

    def test_recovers_longest_matching_chain_after_upload_handle_changes(self):
        self.assertFalse(self.advance(2))
        self.s3.ids = ["another-handle"]
        self.reads.clear()
        self.assertFalse(self.advance(minimum_start_group=2))
        self.assertEqual(min(self.reads), 8 * 512)
        self.s3.ids = ["third-handle"]
        self.assertTrue(self.advance(100, minimum_start_group=3))
        self.assertEqual(self.s3.objects[self.archive.key][0], self.data)

    def test_does_not_adopt_historical_bytes_missing_from_live_upload(self):
        self.assertFalse(self.advance(2))
        self.s3.ids = ["another-handle"]
        del self.s3.parts[7]
        self.reads.clear()
        with self.assertRaisesRegex(TransferError, "at part 4, behind"):
            self.advance(minimum_start_group=2)
        self.assertFalse(self.reads)
        self.assertFalse(self.advance(minimum_start_group=1))
        self.assertEqual(min(self.reads), 4 * 512)
        self.assertEqual(self.s3.parts[7], self.data[6 * 512:7 * 512])

    def test_rejects_replaced_part_before_restoring_foreign_checkpoint(self):
        self.assertFalse(self.advance(2))
        self.s3.ids = ["another-handle"]
        self.s3.parts[2] = b"!" * 512
        self.reads.clear()
        with self.assertRaisesRegex(TransferError, "R2 part 2 changed"):
            self.advance(minimum_start_group=2)
        self.assertFalse(self.reads)

    def test_rebuilds_an_index_of_a_completed_legacy_archive_from_r2(self):
        self.s3.objects[self.archive.key] = (self.data, quoted(self.data), self.archive.object_metadata)
        self.assertTrue(self.advance())
        self.assertFalse(self.reads)
        self.assertFalse(self.s3.new_uploads)
        self.assertEqual(len(json.loads(self.s3.objects[self.archive.index_key][0])), 3)

    def test_slow_trickling_range_yields_to_pinned_mirror(self):
        import transfer_glo30_archive as command

        stream = io.BytesIO(b"abc")
        data = bytearray()
        command.read_timed_range(stream, data, 3, 10)
        self.assertEqual(data, b"abc")
        class TricklingResponse(io.BytesIO):
            def read1(self, size):
                return super().read1(min(size, 1))
        data = bytearray()
        with patch.object(command.time, "monotonic", side_effect=[0, 0, 31]):
            with self.assertRaises(TimeoutError):
                command.read_timed_range(TricklingResponse(b"abc"), data, 3, 30)
        self.assertEqual(data, b"a")
        primary, mirror = self.archive.urls
        self.assertEqual(batch.replace(self.archive, mirror_first=True).urls, (mirror, primary))

    def test_single_origin_resumes_only_the_unread_verified_range(self):
        import transfer_glo30_archive as command

        archive = batch.replace(self.archive, size=6, use_mirror=False)
        url, etag = archive.urls[0]
        # A partial read, an invalid Content-Range, then an oversized response and a correct retry.
        replies = iter([(0, "bytes 0-5/6", b"abc"), (3, "bytes 2-5/6", b"bad"),
                        (3, "bytes 3-5/6", b"bad!"), (3, "bytes 3-5/6", b"def")])
        def open_response(request, timeout):
            start, interval, payload = next(replies)
            self.assertEqual(request.full_url, url)
            self.assertEqual(request.get_header("If-match"), etag)
            self.assertEqual(request.get_header("Range"), f"bytes={start}-5")
            response = io.BytesIO(payload)
            response.status = 206
            response.geturl = lambda: url
            response.headers = {"ETag": etag, "Content-Range": interval}
            return response
        with patch.object(command.urllib.request, "urlopen", open_response), patch.object(command.time, "sleep"):
            self.assertEqual(command.source_range(archive, 0, 5), b"abcdef")

    def test_normal_archive_command_reuses_incomplete_regional_upload(self):
        import transfer_glo30_archive as command

        self.s3.parts = {1: self.data[:512]}
        with (patch("sys.argv", ["transfer_glo30_archive.py", "--source", "no", "--part-mib", "5"]),
              patch.object(command, "regional_archive", return_value=self.archive),
              patch.object(command, "make_client", return_value=(self.s3, ClientError)),
              patch.object(batch, "run_batch", return_value=True) as resume,
              patch.object(command, "upload_archive", side_effect=AssertionError("started a second upload"))):
            self.assertEqual(command.main(), 0)
        resume.assert_called_once_with(self.s3, self.archive, 5 * batch.MIB, 1, 8, initialize=True)

    def test_interrupted_existing_upload_resumes_both_digests_and_pax_index(self):
        self.s3.parts = {n: self.data[(n - 1) * 512:n * 512] for n in (1, 3, 5, 6)}
        self.s3.fail_key = "00004.json"
        with self.assertRaisesRegex(RuntimeError, "interruption"):
            self.advance()
        self.assertEqual(sorted(self.s3.writes), [2, 4])
        self.s3.fail_key = None
        self.assertFalse(self.advance())
        self.reads.clear()
        self.assertFalse(self.advance())
        self.assertEqual(min(self.reads), 4 * 512)
        self.assertEqual(sorted(self.s3.writes), [2, 4, 7, 8])
        self.s3.fail_key = self.archive.index_key
        with self.assertRaisesRegex(RuntimeError, "interruption"):
            self.advance(100)
        self.s3.fail_key = None
        self.reads.clear()
        self.assertTrue(self.advance())
        self.assertFalse(self.reads)
        self.assertEqual(self.s3.new_uploads, 0)
        self.assertEqual(self.s3.completions, 1)
        self.assertEqual(self.s3.objects[self.archive.key][0], self.data)
        rows = json.loads(self.s3.objects[self.archive.index_key][0])
        self.assertEqual(len(rows), 3)
        for i, (_, start, length) in enumerate(rows):
            self.assertEqual(self.data[start:start + length], bytes([i + 1]) * (3000 + i * 19))

    def test_rejects_mismatched_existing_part_without_overwriting_it(self):
        self.s3.parts = {1: b"!" * 512}
        with self.assertRaisesRegex(TransferError, "differs from R2 part"):
            self.advance()
        self.assertEqual(self.s3.parts[1], b"!" * 512)
        self.assertNotIn(1, self.s3.writes)
        self.assertFalse(self.s3.completions)

    def test_preexisting_part_changed_after_checkpoint_cannot_complete(self):
        self.advance()
        self.s3.parts[1] = b"x" * 512
        with self.assertRaisesRegex(TransferError, "changed before completion"):
            self.advance(100)
        self.assertFalse(self.s3.completions)

    def test_finalization_rejects_a_duplicate_across_checkpoint_boundaries(self):
        self.archive, self.data = fixture(duplicate=True)
        with self.assertRaisesRegex(TransferError, "duplicate TIFF"):
            self.advance(100)
        self.assertFalse(self.s3.completions)

    def test_does_not_create_or_modify_ambiguous_multipart_sessions(self):
        self.s3.ids = ["one", "two"]
        with self.assertRaisesRegex(TransferError, "found 2"):
            self.advance(initialize=True)
        self.assertEqual(self.s3.writes, [])
        self.assertEqual(self.s3.new_uploads, 0)

    def test_failed_initializer_can_be_reclaimed_after_its_lease(self):
        self.s3.ids = []
        prefix = f"transfer-regional-v1/{self.archive.name}/{self.archive.md5}"
        key = f"{prefix}/initialization"
        self.s3.put_object(Key=key, Body=b"old", IfNoneMatch="*")
        with self.assertRaisesRegex(TransferError, "found 0"):
            self.advance(initialize=True)
        self.s3.modified[key] = datetime.now(timezone.utc) - timedelta(minutes=11)
        self.assertTrue(self.advance(100, initialize=True))
        self.assertEqual(self.s3.new_uploads, 1)

    def test_only_explicit_initializer_creates_a_new_upload(self):
        self.s3.ids = []
        with self.assertRaisesRegex(TransferError, "found 0"):
            self.advance()
        self.assertTrue(self.advance(100, initialize=True))
        self.assertTrue(self.advance(initialize=True))
        self.assertEqual(self.s3.new_uploads, 1)


if __name__ == "__main__":
    unittest.main()
