#!/usr/bin/env python3
"""Retry completed Codex turns whose Langfuse checkpoint is missing."""

import json
import os
from pathlib import Path
import subprocess
import sys
import time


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
    now = time.time()
    failures = 0
    recovered = 0
    for path in sessions.glob("*/*/*/*.jsonl"):
        age = now - path.stat().st_mtime
        if not 120 <= age <= 2 * 86400:
            continue
        complete = completed_turns(path)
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
        result = subprocess.run(
            ["node", str(bundle)],
            input=json.dumps({"transcript_path": str(path)}),
            text=True,
            env=env,
            stdout=subprocess.DEVNULL,
            timeout=120,
            check=False,
        )
        if result.returncode:
            failures += 1
            print(f"trace recovery failed for {path.name}", file=sys.stderr)
        else:
            recovered += 1
    print(f"trace recovery: {recovered} sessions replayed, {failures} failed")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
