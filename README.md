# Langfuse Codex Plugin

Codex plugin that sends OpenAI Codex session telemetry to Langfuse. It traces agent turns, model generations, reasoning summaries, system prompts, tool calls, images, subagent threads, skills, and token usage.

Langfuse also documents this integration on the [Codex integration page](https://langfuse.com/integrations/developer-tools/codex).

## Quick Start

Add the plugin marketplace:

```bash
codex plugin marketplace add langfuse/codex-observability-plugin
```

Then enable hooks and the plugin in `~/.codex/config.toml`, or only for one project in `<project>/.codex/config.toml`:

```toml
[features]
hooks = true

[plugins."tracing@codex-observability-plugin"]
enabled = true
```

Restart Codex after changing the config. When **Hooks need review** appears, review the Langfuse `Stop` hook in `/hooks` and trust it. An installed and enabled plugin is not yet a trusted hook, and no traces are uploaded before you trust it. Codex records trust against the current hook hash, so a plugin update can require another review.

## Supported Versions

- Codex `0.143` and newer
- Node.js `22` and newer
- The `npm` CLI on your `PATH`, which Codex uses to fetch the plugin from the npm registry
- Langfuse Cloud, or self-hosted Langfuse `3.95.0` and newer

## Langfuse Credentials

Create `~/.codex/langfuse.json` (global) or `<project>/.codex/langfuse.json` (per-project) with your Langfuse credentials.

```json
{
  "enabled": true,
  "public_key": "pk-lf-...",
  "secret_key": "sk-lf-...",
  "base_url": "https://cloud.langfuse.com"
}
```

Only `enabled`, `public_key` and `secret_key` are required. If `base_url` is not set, the plugin uses `https://cloud.langfuse.com` for the 🇪🇺 EU region. The other regions are `https://us.cloud.langfuse.com` (🇺🇸 US), `https://jp.cloud.langfuse.com` (🇯🇵 Japan) and `https://hipaa.cloud.langfuse.com` (⚕️ HIPAA).

You can also set credentials with environment variables:

```bash
export TRACE_TO_LANGFUSE="true"
export LANGFUSE_PUBLIC_KEY="pk-lf-..."
export LANGFUSE_SECRET_KEY="sk-lf-..."
export LANGFUSE_BASE_URL="https://cloud.langfuse.com"
```

Tracing stays off until `enabled` or `TRACE_TO_LANGFUSE` is true, so you opt in explicitly. Config is resolved as defaults, then `~/.codex/langfuse.json`, then `<project>/.codex/langfuse.json`, then environment variables, and the environment wins. `LANGFUSE_CODEX_*` variables take precedence over the matching `LANGFUSE_*` ones, so you can scope credentials to Codex without disturbing other Langfuse tooling on the same machine.

The remaining options are settable both ways, as a `langfuse.json` key or as the matching `LANGFUSE_CODEX_*` variable:

- `environment` labels the traces with an environment, for example `production`.
- `user_id` attaches a user to every trace. It defaults to the Codex auth email, if one is found.
- `tags` adds your own tags to every trace, either as a JSON array or as a comma-separated list.
- `metadata` attaches a JSON object to every trace.
- `skill_tags` tags traces with `skill:<name>` for every skill invoked in the turn, and defaults to `true`.
- `trace_seed` derives deterministic trace ids, so a headless caller knows a run's trace id up front. Use a unique seed per session.
- `max_history_chars` caps the conversation history attached to each model generation, keeping the most recent messages up to this many serialized characters and replacing older ones with a single "earlier message(s) omitted" marker. It defaults to `200000`, and `0` disables the cap. Tool spans always keep their full output. Raising it or disabling it can exhaust memory on long sessions.
- `debug` logs verbosely to stderr, and defaults to `false`.
- `fail_on_error` fails the hook on upload errors instead of failing open, and defaults to `false`.

Everything the plugin traces is uploaded to Langfuse, including prompts and tool inputs and outputs, so do not enable it for sessions containing data you do not want stored there.

## Delivery recovery and monitoring

The Stop hook saves each rollout in `~/.codex/langfuse-queue` before starting a detached upload worker. Failed jobs remain there for retry. A turn is recorded in `<rollout>.langfuse` only after its trace batches and media uploads succeed. Attachment outcomes are recorded separately in `<rollout>.langfuse-media`, one receipt per media ID. Both receipts use atomic replacement and a lock for each record.

Run `LANGFUSE_CODEX_SCAN_QUEUE=true node plugins/tracing/dist/index.mjs` on a timer to restart queued jobs after a crash or reboot. Run `python3 plugins/tracing/scripts/recover_completed.py plugins/tracing/dist/index.mjs node` on the same timer to discover completed turns without a checkpoint from the last 30 days. These commands can be used in a systemd user timer or a macOS LaunchAgent.

For an explicitly constructed verified Stop/Worker bootstrap, the optional
`eligibility.readCurrent` provider supplies current owner-authorized exact
UUID enrollment cutoffs, permanent denials, and independent evidence binding
the selected session's original start and unforked lineage to the exact first
rollout line (UTF-8 SHA-256, without its newline). Missing or inconsistent
evidence holds the job, including when policy changes before submission. In
this mode nested rollout discovery and external trace parent attachment are
not enabled. Any pre-cutoff turn blocks the rollout because older history
could otherwise be included in a newer generation. Neither mtime nor a queue
payload is an authority. The provider must enforce freshness and durable
denials and must fail closed; there is no environment switch, production
provider, nor authorization bootstrap in this repository slice. Eligibility
only limits which local sessions may proceed. It does not implement collector
content projection, change media policy, or cover the standalone legacy
recovery script until separately integrated.


Run `python3 plugins/tracing/scripts/monitor_delivery.py <CA certificate>` on an independent timer. It writes `~/.codex/langfuse-monitor.json` with queue depth, oldest pending age, failed attempts, media failures, the latest verified backend receipt, and p95 backend visibility delay for up to 20 recent completed turns. It prints an alert and exits with status 2 when a turn or media upload stays pending for more than 60 seconds, or a checkpointed recent turn is not visible after 60 seconds. The healthy-network visibility target is p95 below 10 seconds. The monitor reads credentials from `~/.codex/langfuse.json` and passes them to `curl` through standard input.

## Contributing

See the [contributing guide](./CONTRIBUTING.md).

## License

[MIT](./LICENSE)
