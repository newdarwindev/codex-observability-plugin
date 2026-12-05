#!/usr/bin/env python3
"""Write local Langfuse delivery metrics and alert on pending turns."""

import base64
from datetime import datetime, timezone
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlencode

from turn_ownership import ancestor_turn_ids, session_index


def timestamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()


def completed_turns(path):
    session_id = path.stem[-36:]
    completed = []
    with path.open(encoding="utf-8", errors="replace") as transcript:
        for line in transcript:
            if '"task_complete"' not in line:
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            payload = event.get("payload", {})
            if (
                event.get("type") != "event_msg"
                or payload.get("type") != "task_complete"
            ):
                continue
            turn_id = payload.get("turn_id")
            if turn_id:
                completed.append((session_id, turn_id, timestamp(event["timestamp"])))
    return completed


def observations(config, ca_file, session_id):
    query = json.dumps(
        [
            {
                "type": "string",
                "column": "sessionId",
                "operator": "=",
                "value": session_id,
            }
        ]
    )
    params = {
        "limit": 1000,
        "fields": "core,basic,time,metadata,trace_context",
        "filter": query,
    }
    authorization = base64.b64encode(
        f"{config['public_key']}:{config['secret_key']}".encode()
    ).decode()
    curl_config = f'header = "Authorization: Basic {authorization}"\n'
    endpoint = config["base_url"].rstrip("/") + "/api/public/v2/observations"
    rows = []
    cursor = None
    seen = set()
    deadline = time.monotonic() + 45
    for _ in range(100):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise RuntimeError("Langfuse readback exceeded 45 seconds")
        if cursor:
            params["cursor"] = cursor
        url = endpoint + "?" + urlencode(params)
        result = subprocess.run(
            [
                "/usr/bin/curl",
                "-sS",
                "--fail",
                "--max-time",
                str(min(6, remaining)),
                "--cacert",
                ca_file,
                "--config",
                "-",
                url,
            ],
            input=curl_config,
            text=True,
            capture_output=True,
            timeout=min(8, remaining + 2),
            check=False,
        )
        if result.returncode:
            raise RuntimeError(
                f"Langfuse readback failed with curl exit {result.returncode}"
            )
        page = json.loads(result.stdout)
        rows.extend(page.get("data", []))
        cursor = page.get("meta", {}).get("cursor")
        if not cursor:
            break
        if cursor in seen:
            raise RuntimeError("Langfuse readback repeated a pagination cursor")
        seen.add(cursor)
    else:
        raise RuntimeError("Langfuse readback exceeded 100 pages")
    return rows


def main():
    ca_file = sys.argv[1]
    home = Path.home()
    now = time.time()
    queue = home / ".codex/langfuse-queue"
    sessions = home / ".codex/sessions"
    pending_ages = []
    queue_jobs = list(queue.glob("*.json"))
    for job in queue_jobs:
        pending_ages.append(max(0, now - job.stat().st_mtime))
    failed_attempts = 0
    for status in queue.glob("*.json.status"):
        try:
            failed_attempts += int(json.loads(status.read_text()).get("attempts", 1))
        except (OSError, ValueError, TypeError):
            failed_attempts += 1

    recent = []
    pending_turns = 0
    last_checkpoint_at = None
    index = session_index(sessions)
    started_cache = {}
    for rollout in sessions.glob("*/*/*/*.jsonl"):
        age = now - rollout.stat().st_mtime
        if age > 30 * 86400:
            continue
        sidecar = Path(f"{rollout}.langfuse")
        uploaded = set(sidecar.read_text().splitlines()) if sidecar.exists() else set()
        if sidecar.exists():
            last_checkpoint_at = max(last_checkpoint_at or 0, sidecar.stat().st_mtime)
        inherited = ancestor_turn_ids(rollout.stem[-36:], index, started_cache)
        for session_id, turn_id, completed_at in completed_turns(rollout):
            if turn_id in inherited:
                continue
            turn_age = max(0, now - completed_at)
            if turn_id not in uploaded:
                pending_turns += 1
                pending_ages.append(turn_age)
            elif turn_age <= 3600:
                recent.append((session_id, turn_id, completed_at))
        recovery_status = Path(f"{rollout}.langfuse-recovery-status")
        if recovery_status.exists():
            try:
                failed_attempts += int(
                    json.loads(recovery_status.read_text()).get("attempts", 1)
                )
            except (OSError, ValueError, TypeError):
                failed_attempts += 1

    media_failed = 0
    oldest_media_failure = 0
    for receipt in sessions.glob("*/*/*/*.jsonl.langfuse-media/*.json"):
        try:
            record = json.loads(receipt.read_text())
        except (OSError, ValueError):
            continue
        if record.get("state") == "failed":
            media_failed += 1
            oldest_media_failure = max(
                oldest_media_failure, max(0, now - timestamp(record["updatedAt"]))
            )

    config = json.loads((home / ".codex/langfuse.json").read_text())
    recent = sorted(recent, key=lambda row: row[2], reverse=True)[:20]
    by_session = {}
    for session_id, turn_id, completed_at in recent:
        by_session.setdefault(session_id, {})[turn_id] = completed_at
    delays = []
    unmatched = set(recent)
    backend_error = None
    last_verified = None
    for session_id, wanted in by_session.items():
        try:
            rows = observations(config, ca_file, session_id)
        except (OSError, ValueError, subprocess.TimeoutExpired, RuntimeError) as error:
            backend_error = str(error)
            break
        for row in rows:
            turn_id = row.get("metadata", {}).get("codex.turn_id")
            if turn_id not in wanted:
                continue
            matched = (session_id, turn_id, wanted[turn_id])
            if matched not in unmatched:
                continue
            unmatched.remove(matched)
            delay = max(0, timestamp(row["createdAt"]) - wanted[turn_id])
            delays.append(delay)
            if not last_verified or wanted[turn_id] > last_verified["completedAtUnix"]:
                last_verified = {
                    "sessionId": session_id,
                    "turnId": turn_id,
                    "completedAtUnix": wanted[turn_id],
                    "visibleAt": row["createdAt"],
                    "delaySeconds": round(delay, 3),
                }
    delays.sort()
    p95 = delays[math.ceil(len(delays) * 0.95) - 1] if delays else None
    oldest_unverified = max((now - row[2] for row in unmatched), default=0)
    oldest_pending = max(pending_ages, default=0)
    alerts = []
    if oldest_pending > 60:
        alerts.append("pending turn older than 60 seconds")
    if oldest_media_failure > 60:
        alerts.append("media failure older than 60 seconds")
    if oldest_unverified > 60 and not backend_error:
        alerts.append("checkpointed turn not visible after 60 seconds")
    if backend_error:
        alerts.append("backend readback failed")
    metrics = {
        "measuredAt": datetime.now(timezone.utc).isoformat(),
        "queueDepth": len(queue_jobs),
        "uncheckpointedTurns": pending_turns,
        "oldestPendingAgeSeconds": round(oldest_pending, 3),
        "failedAttempts": failed_attempts,
        "mediaFailures": media_failed,
        "oldestMediaFailureAgeSeconds": round(oldest_media_failure, 3),
        "backendVisibilityP95Seconds": round(p95, 3) if p95 is not None else None,
        "backendVisibilitySamples": len(delays),
        "oldestUnverifiedAgeSeconds": round(oldest_unverified, 3),
        "lastCheckpointAt": (
            datetime.fromtimestamp(last_checkpoint_at, timezone.utc).isoformat()
            if last_checkpoint_at
            else None
        ),
        "lastVerifiedReceipt": last_verified,
        "backendError": backend_error,
        "alerts": alerts,
    }
    destination = home / ".codex/langfuse-monitor.json"
    with tempfile.NamedTemporaryFile(
        "w", dir=destination.parent, delete=False
    ) as temporary:
        os.chmod(temporary.name, 0o600)
        json.dump(metrics, temporary, indent=2)
        temporary.write("\n")
        temporary.flush()
        os.fsync(temporary.fileno())
    os.replace(temporary.name, destination)
    print(
        f"Langfuse monitor: queue={len(queue_jobs)} pending={pending_turns} "
        f"media_failed={media_failed} visibility_p95={metrics['backendVisibilityP95Seconds']} "
        f"alerts={len(alerts)}"
    )
    for alert in alerts:
        print(f"ALERT: {alert}", file=sys.stderr)
    return 2 if alerts else 0


if __name__ == "__main__":
    raise SystemExit(main())
