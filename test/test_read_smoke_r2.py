import os
import sys
import unittest
from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path
from unittest.mock import patch

from botocore.exceptions import ClientError, ReadTimeoutError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "data"))
import read_smoke_r2


class SmokeReaderTests(unittest.TestCase):
    def test_stream_timeout_after_valid_headers_reports_temporary_failure(self):
        env = dict(ELEVATION_R2_ENDPOINT="https://example.invalid", ELEVATION_R2_ACCESS_KEY_ID="test",
                   ELEVATION_R2_SECRET_ACCESS_KEY="test")
        args = ["reader", "range", "key", "0", "4", "4"]
        with patch.dict(os.environ, env), patch.object(sys, "argv", args), patch.object(read_smoke_r2, "Session") as session:
            client = session.return_value.create_client.return_value
            body = client.get_object.return_value["Body"]
            body.read.side_effect = ReadTimeoutError(endpoint_url="https://example.invalid")
            client.get_object.return_value = {"Body": body, "ContentRange": "bytes 0-3/4", "ContentLength": 4}
            with redirect_stderr(StringIO()):
                self.assertEqual(read_smoke_r2.cli(), os.EX_TEMPFAIL)
            body.close.assert_called_once()

    def test_authentication_and_invalid_ranges_are_permanent(self):
        denied = ClientError({"Error": {"Code": "AccessDenied"}, "ResponseMetadata": {"HTTPStatusCode": 403}}, "GetObject")
        for failure in (denied, read_smoke_r2.ReleaseError("Unexpected R2 range response.")):
            with self.subTest(failure=type(failure).__name__), patch.object(read_smoke_r2, "main", side_effect=failure):
                with redirect_stderr(StringIO()):
                    self.assertEqual(read_smoke_r2.cli(), 1)
