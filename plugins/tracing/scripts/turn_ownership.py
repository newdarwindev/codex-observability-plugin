"""Match the exporter's ownership rule for turns copied into subagent rollouts."""

import json


def session_index(sessions):
    index = {}
    for path in sessions.glob("*/*/*/*.jsonl"):
        try:
            with path.open(encoding="utf-8", errors="replace") as transcript:
                header = json.loads(transcript.readline())
        except (OSError, ValueError):
            continue
        if header.get("type") != "session_meta":
            continue
        meta = header.get("payload", {})
        if isinstance(meta.get("id"), str):
            index.setdefault(meta["id"], (path, meta.get("parent_thread_id")))
    return index


def ancestor_turn_ids(session_id, index, started_cache=None):
    """A child must not export a turn started in one of its ancestors."""
    started_cache = started_cache if started_cache is not None else {}
    inherited = set()
    seen = {session_id}
    entry = index.get(session_id)
    ancestor = entry[1] if entry else None
    while isinstance(ancestor, str) and ancestor not in seen:
        seen.add(ancestor)
        entry = index.get(ancestor)
        if entry is None:
            break
        path, ancestor = entry
        if path not in started_cache:
            started = set()
            try:
                with path.open(encoding="utf-8", errors="replace") as transcript:
                    for line in transcript:
                        if '"task_started"' not in line:
                            continue
                        try:
                            event = json.loads(line)
                        except ValueError:
                            continue
                        payload = event.get("payload", {})
                        if (
                            event.get("type") == "event_msg"
                            and payload.get("type") == "task_started"
                            and isinstance(payload.get("turn_id"), str)
                        ):
                            started.add(payload["turn_id"])
            except OSError:
                break
            started_cache[path] = started
        inherited.update(started_cache[path])
    return inherited
