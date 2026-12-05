"""Regression tests for backend visibility readback."""

import json
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from monitor_delivery import observations


class ObservationPagination(unittest.TestCase):
    def test_reads_beyond_five_pages(self):
        pages = [
            SimpleNamespace(
                returncode=0,
                stdout=json.dumps(
                    {
                        "data": [{"id": str(index)}],
                        "meta": {"cursor": str(index + 1) if index < 6 else None},
                    }
                ),
            )
            for index in range(7)
        ]
        config = {
            "base_url": "https://example.com",
            "public_key": "pk",
            "secret_key": "sk",
        }
        with patch("monitor_delivery.subprocess.run", side_effect=pages) as run:
            rows = observations(config, "/tmp/ca.pem", "session")
        self.assertEqual(len(rows), 7)
        self.assertEqual(run.call_count, 7)
        self.assertIn("cursor=6", run.call_args.args[0][-1])
        self.assertIn("limit=1000", run.call_args.args[0][-1])

    def test_repeated_cursor_fails(self):
        page = SimpleNamespace(
            returncode=0,
            stdout=json.dumps({"data": [], "meta": {"cursor": "same"}}),
        )
        config = {
            "base_url": "https://example.com",
            "public_key": "pk",
            "secret_key": "sk",
        }
        with patch("monitor_delivery.subprocess.run", return_value=page) as run:
            with self.assertRaisesRegex(RuntimeError, "repeated"):
                observations(config, "/tmp/ca.pem", "session")
        self.assertEqual(run.call_count, 2)


if __name__ == "__main__":
    unittest.main()
