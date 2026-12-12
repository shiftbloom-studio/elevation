import json
from pathlib import Path
import sys
import unittest
from unittest.mock import MagicMock, call, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "data"))
import r2_release as r2


class TokenPreflightTest(unittest.TestCase):
    def response(self, status, delay=None):
        response = MagicMock(status=status)
        response.__enter__.return_value = response
        response.getheader.return_value = delay
        response.read.return_value = json.dumps({
            "success": True, "result": {"status": "active", "id": "1" * 32}
        }).encode()
        connection = MagicMock()
        connection.getresponse.return_value = response
        return connection

    def test_waits_for_retry_after_and_still_verifies_the_active_token(self):
        connections = [self.response(429, "7"), self.response(200)]
        with patch.object(r2.http.client, "HTTPSConnection", side_effect=connections) as dial, patch.object(r2.time, "sleep") as pause:
            self.assertEqual(r2.verify_token_at("/test", "example"), "1" * 32)
        pause.assert_called_once_with(7)
        self.assertEqual(dial.call_count, 2)
        for connection in connections:
            connection.close.assert_called_once()

    def test_bounds_repeated_throttling_and_honors_a_long_delay(self):
        with patch.object(r2.http.client, "HTTPSConnection", side_effect=[self.response(429) for _ in range(3)]), patch.object(r2.time, "sleep") as pause:
            with self.assertRaisesRegex(r2.ReleaseError, "HTTP 429"):
                r2.verify_token_at("/test", "example")
            self.assertEqual(pause.call_args_list, [call(10), call(20)])
        with patch.object(r2.http.client, "HTTPSConnection", return_value=self.response(429, "180")) as dial, patch.object(r2.time, "sleep") as pause:
            with self.assertRaisesRegex(r2.ReleaseError, "HTTP 429"):
                r2.verify_token_at("/test", "example")
            dial.assert_called_once()
            pause.assert_not_called()

    def test_http_date_and_denied_access(self):
        with patch.object(r2.time, "time", return_value=0):
            self.assertEqual(r2.token_retry_delay("Thu, 01 Jan 1970 00:00:27 GMT", 0), 27)
        with patch.object(r2.http.client, "HTTPSConnection", return_value=self.response(403)), patch.object(r2.time, "sleep") as pause:
            self.assertIsNone(r2.verify_token_at("/test", "example"))
            pause.assert_not_called()
