"""Inherited task completions belong to their ancestor transcript."""

import json
from datetime import datetime, timezone
from contextlib import redirect_stdout
import io
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch

import monitor_delivery
import recover_completed
from turn_ownership import ancestor_turn_ids, session_index


class TurnOwnership(unittest.TestCase):
    def test_child_inherits_parent_and_grandparent_turns_only(self):
        with tempfile.TemporaryDirectory() as directory:
            sessions = Path(directory)

            def write(name, parent, starts):
                path = sessions / "2026/12/05" / f"rollout-{name}.jsonl"
                path.parent.mkdir(parents=True, exist_ok=True)
                rows = [
                    {
                        "type": "session_meta",
                        "payload": {"id": name, "parent_thread_id": parent},
                    }
                ]
                rows.extend(
                    {
                        "type": "event_msg",
                        "payload": {"type": "task_started", "turn_id": turn},
                    }
                    for turn in starts
                )
                path.write_text("\n".join(json.dumps(row) for row in rows) + "\n")

            write("root", None, ["root-turn"])
            write("child", "root", ["child-turn"])
            write("grandchild", "child", ["grandchild-turn"])
            index = session_index(sessions)
            self.assertEqual(ancestor_turn_ids("root", index), set())
            self.assertEqual(ancestor_turn_ids("child", index), {"root-turn"})
            self.assertEqual(
                ancestor_turn_ids("grandchild", index), {"root-turn", "child-turn"}
            )
            self.assertNotIn("grandchild-turn", ancestor_turn_ids("grandchild", index))

    def test_missing_ancestor_does_not_hide_child_turns(self):
        with tempfile.TemporaryDirectory() as directory:
            sessions = Path(directory)
            path = sessions / "2026/12/05/rollout-child.jsonl"
            path.parent.mkdir(parents=True)
            path.write_text(
                json.dumps(
                    {
                        "type": "session_meta",
                        "payload": {"id": "child", "parent_thread_id": "missing"},
                    }
                )
                + "\n"
            )
            self.assertEqual(ancestor_turn_ids("child", session_index(sessions)), set())

    def test_monitor_and_recovery_ignore_receipted_ancestor_turn(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            sessions = home / ".codex/sessions/2026/12/05"
            sessions.mkdir(parents=True)
            parent_id = "00000000-0000-0000-0000-000000000001"
            child_id = "00000000-0000-0000-0000-000000000002"
            turn_id = "00000000-0000-0000-0000-000000000003"
            timestamp = datetime.fromtimestamp(
                time.time() - 7200, timezone.utc
            ).isoformat()

            def write(name, thread_id, parent=None):
                path = sessions / f"rollout-{name}-{thread_id}.jsonl"
                rows = [
                    {
                        "type": "session_meta",
                        "payload": {"id": thread_id, "parent_thread_id": parent},
                    },
                    {
                        "type": "event_msg",
                        "timestamp": timestamp,
                        "payload": {"type": "task_started", "turn_id": turn_id},
                    },
                    {
                        "type": "event_msg",
                        "timestamp": timestamp,
                        "payload": {"type": "task_complete", "turn_id": turn_id},
                    },
                ]
                path.write_text("\n".join(json.dumps(row) for row in rows) + "\n")
                old = time.time() - 3600
                os.utime(path, (old, old))
                return path

            parent = write("parent", parent_id)
            write("child", child_id, parent_id)
            Path(str(parent) + ".langfuse").write_text(turn_id + "\n")
            (home / ".codex/langfuse.json").write_text(
                json.dumps(
                    {
                        "base_url": "https://example.com",
                        "public_key": "pk",
                        "secret_key": "sk",
                    }
                )
            )
            with patch.object(
                monitor_delivery.Path, "home", return_value=home
            ), patch.object(
                monitor_delivery.sys, "argv", ["monitor_delivery.py", "/tmp/ca.pem"]
            ), patch.object(
                monitor_delivery, "observations"
            ) as observations:
                with redirect_stdout(io.StringIO()):
                    monitor_delivery.main()
            observations.assert_not_called()
            metrics = json.loads((home / ".codex/langfuse-monitor.json").read_text())
            self.assertEqual(metrics["uncheckpointedTurns"], 0)

            with patch.object(
                recover_completed.Path, "home", return_value=home
            ), patch.object(
                recover_completed.sys, "argv", ["recover_completed.py", "bundle.mjs"]
            ), patch.object(
                recover_completed.subprocess, "run"
            ) as run:
                with redirect_stdout(io.StringIO()):
                    self.assertEqual(recover_completed.main(), 0)
            run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
