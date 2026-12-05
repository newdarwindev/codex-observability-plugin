#!/usr/bin/env python3
"""Retry completed Codex turns whose Langfuse checkpoint is missing."""

import json
import os
from pathlib import Path
import subprocess
import sys
import time

from turn_ownership import ancestor_turn_ids, session_index


def export_timeout(size_bytes: int) -> int:
    """Allow large transcripts to finish while bounding a stuck replay."""
    chunk = 32 * 1024 * 1024
    return min(10800, max(3600, ((size_bytes + chunk - 1) // chunk) * 1800))


def completed_turns(path: Path) -> set[str]:
    turns = set()
    with path.open(encoding="utf-8", errors="replace") as transcript:
        for line in transcript:
            if '"task_complete"' not in line:
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if event.get("type") == "event_msg":
                payload = event.get("payload", {})
                if payload.get("type") == "task_complete" and payload.get("turn_id"):
                    turns.add(payload["turn_id"])
    return turns


def main() -> int:
    home = Path.home()
    sessions = home / ".codex" / "sessions"
    bundle = Path(sys.argv[1])
    node = sys.argv[2] if len(sys.argv) > 2 else "node"
    now = time.time()
    failures = 0
    recovered = 0
    paths = sorted(
        sessions.glob("*/*/*/*.jsonl"),
        key=lambda item: item.stat().st_mtime,
        reverse=True,
    )
    index = session_index(sessions)
    started_cache = {}
    for path in paths:
        age = now - path.stat().st_mtime
        if not 120 <= age <= 30 * 86400:
            continue
        complete = completed_turns(path) - ancestor_turn_ids(
            path.stem[-36:], index, started_cache
        )
        if not complete:
            continue
        sidecar = Path(f"{path}.langfuse")
        uploaded = set(sidecar.read_text().splitlines()) if sidecar.exists() else set()
        if complete <= uploaded:
            continue
        env = os.environ.copy()
        env["LANGFUSE_CODEX_ASYNC"] = "false"
        env["LANGFUSE_CODEX_FAIL_ON_ERROR"] = "true"
        env.pop("LANGFUSE_CODEX_SCAN_QUEUE", None)
        try:
            result = subprocess.run(
                [node, str(bundle)],
                input=json.dumps({"transcript_path": str(path)}),
                text=True,
                env=env,
                stdout=subprocess.DEVNULL,
                timeout=export_timeout(path.stat().st_size),
                check=False,
            )
            failed = result.returncode != 0
        except subprocess.TimeoutExpired:
            failed = True
        if failed:
            failures += 1
            status = Path(f"{path}.langfuse-recovery-status")
            try:
                previous = json.loads(status.read_text())
            except (OSError, json.JSONDecodeError):
                previous = {}
            status.write_text(
                json.dumps(
                    {
                        "attempts": previous.get("attempts", 0) + 1,
                        "failedAt": time.time(),
                    }
                )
            )
            print(f"trace recovery failed for {path.name}", file=sys.stderr)
        else:
            Path(f"{path}.langfuse-recovery-status").unlink(missing_ok=True)
            recovered += 1
    print(f"trace recovery: {recovered} sessions replayed, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
