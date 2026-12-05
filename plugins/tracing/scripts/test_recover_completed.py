"""Regression tests for long historical trace replays."""

import unittest

from recover_completed import export_timeout


class ReplayTimeout(unittest.TestCase):
    def test_large_transcripts_get_bounded_time(self):
        mib = 1024 * 1024
        self.assertEqual(export_timeout(1 * mib), 3600)
        self.assertEqual(export_timeout(34 * mib), 3600)
        self.assertEqual(export_timeout(158 * mib), 9000)
        self.assertEqual(export_timeout(400 * mib), 10800)


if __name__ == "__main__":
    unittest.main()
