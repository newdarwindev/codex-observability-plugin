import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { createServer } from "node:https";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

test("explicit Stop and Worker share held batches; independent storage alone permits checkpoint", async (t) => {
  const d = await fs.mkdtemp(join(tmpdir(), "synthetic-verified-hook-"));
  t.after(() => fs.rm(d, { recursive: true, force: true }));
  const caFile = join(d, "fixture-cert.pem"),
    keyFile = join(d, "fixture-key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=fixture",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      keyFile,
      "-out",
      caFile,
    ],
    { stdio: "ignore" },
  );
  const caPem = await fs.readFile(caFile, "utf8");
  const caSha256 = createHash("sha256").update(caPem).digest("hex");
  const tls = { key: await fs.readFile(keyFile), cert: caPem };
  const cwd = join(d, "work");
  const journal = join(d, "journal");
  const home = join(d, "home");
  const cd = join(home, ".codex");
  const logs = join(cd, "sessions", "2026", "12", "06");
  for (const dir of [cwd, journal, logs]) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const rollout = join(logs, "rollout.jsonl");
  const job = join(d, "synthetic-job.json");
  const payload = {
    hook_event_name: "Stop",
    session_id: "synthetic-session",
    turn_id: "synthetic-turn",
    transcript_path: rollout,
  };
  const timestamp = "2026-12-06T12:00:00.000Z";
  const ev = (type, payload) => ({ timestamp, type, payload });
  await fs.writeFile(
    rollout,
    [
      ev("session_meta", { id: "synthetic-session", cli_version: "0.149.0" }),
      ev("event_msg", { type: "task_started", turn_id: "synthetic-turn" }),
      ev("event_msg", { type: "user_message", message: "Synthetic, no real data" }),
      ev("response_item", {
        type: "function_call",
        name: "fixture_calculate",
        call_id: "synthetic-call",
        arguments: "{}",
      }),
      ev("response_item", { type: "function_call_output", call_id: "synthetic-call", output: "4" }),
      ev("event_msg", { type: "agent_message", message: "Four" }),
      ev("event_msg", { type: "task_complete", turn_id: "synthetic-turn" }),
    ]
      .map((x) => JSON.stringify(x))
      .join("\n") + "\n",
  );
  await fs.writeFile(job, JSON.stringify(payload), { mode: 0o600 });
  // Programmatic harness dispatch deliberately strips only the ambient CLI
  // invocation so both programmatic modes can supply an independent reader.
  const bundle = await fs.readFile(process.env.VERIFIED_HOOK_FIXTURE_BUNDLE, "utf8");
  const pos = bundle.lastIndexOf("\nrunHook().catch(");
  assert.ok(pos >= 0 && bundle.slice(pos).includes("export { runHook };"));
  const file = join(d, "isolated-hook-entry.mjs");
  await fs.writeFile(file, bundle.slice(0, pos) + "\nexport { runHook };\n");
  const stored = new Set();
  const observed = new Set();
  let submissions = 0;
  let proofs = 0;
  let wrongScope = false;
  const server = createServer(tls, async (req, res) => {
    assert.equal(req.socket.remoteAddress, "127.0.0.1");
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    let body = Buffer.concat(parts);
    if (req.method === "GET") {
      proofs++;
      const route = new URL(req.url, "http://fixture");
      let sample;
      if (route.pathname === "/api/public/projects") {
        sample = { data: [{ id: wrongScope ? "wrong" : "synthetic-scope" }] };
      } else {
        assert.equal(route.pathname, "/api/public/v2/observations");
        assert.equal(route.searchParams.get("fields"), "core");
        const traceId = route.searchParams.get("traceId");
        const [{ value: id }] = JSON.parse(route.searchParams.get("filter"));
        sample = {
          data: stored.has(traceId + ":" + id)
            ? [{ id, traceId, projectId: "synthetic-scope" }]
            : [],
          meta: { cursor: null },
        };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(sample));
      return;
    }
    assert.equal(req.url, "/api/public/otel/v1/traces");
    assert.equal(
      req.headers.authorization,
      "Basic " + Buffer.from("pk-lf-synthetic:sk-lf-synthetic").toString("base64"),
    );
    assert.equal(req.headers["content-encoding"], "gzip");
    submissions++;
    const sent = JSON.parse(gunzipSync(body).toString("utf8"))
      .resourceSpans.flatMap((y) => y.scopeSpans)
      .flatMap((y) => y.spans)
      .map((y) => y.traceId + ":" + y.spanId);
    for (const id of sent) observed.add(id);
    for (const id of sent.slice(0, -1)) stored.add(id);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"partialSuccess":{"rejectedSpans":"1"}}');
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `https://127.0.0.1:${server.address().port}`;
  async function invoke(worker, approved = true, input = payload) {
    const wrapper = `
      import {runHook} from ${JSON.stringify(pathToFileURL(file).href)};
      try {
        await runHook(${
          approved
            ? `{project:"synthetic-scope",journalDirectory:${JSON.stringify(journal)}, monitorTrust:${JSON.stringify({ origin: base, caPem, caSha256 })}}`
            : ""
        });
      } catch { process.exitCode=31; }
    `;
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", wrapper], {
        cwd,
        env: {
          PATH: "/usr/bin:/bin",
          NODE_EXTRA_CA_CERTS: caFile,
          HOME: home,
          CODEX_HOME: cd,
          TRACE_TO_LANGFUSE: "true",
          LANGFUSE_CODEX_FAIL_ON_ERROR: "true",
          LANGFUSE_CODEX_ASYNC: "false",
          LANGFUSE_CODEX_USER_ID: "synthetic",
          LANGFUSE_BASE_URL: base,
          LANGFUSE_PUBLIC_KEY: "pk-lf-synthetic",
          LANGFUSE_SECRET_KEY: "sk-lf-synthetic",
          ...(worker ? { LANGFUSE_CODEX_WORKER_JOB: job } : {}),
        },
        stdio: ["pipe", "ignore", "pipe"],
        timeout: 25000,
      });
      let err = "";
      child.stderr.on("data", (x) => (err += x));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, err }));
      child.stdin.end(JSON.stringify(input));
    });
  }
  const first = await invoke(false);
  assert.equal(first.code, 31, first.err);
  const posts = submissions;
  assert.ok(posts > 0 && observed.size > stored.size);
  await assert.rejects(fs.readFile(rollout + ".langfuse"), { code: "ENOENT" });
  const repeatedStop = await invoke(false);
  assert.equal(repeatedStop.code, 31, repeatedStop.err);
  assert.equal(submissions, posts);
  const held = await invoke(true);
  assert.equal(held.code, 0, held.err);
  assert.equal(submissions, posts);
  assert.equal(JSON.parse(await fs.readFile(job + ".status", "utf8")).state, "verification-held");
  for (const id of observed) stored.add(id);
  wrongScope = true;
  const wronglyBound = await invoke(true);
  assert.equal(wronglyBound.code, 0, wronglyBound.err);
  await assert.rejects(fs.readFile(rollout + ".langfuse"), { code: "ENOENT" });
  assert.equal(submissions, posts);
  wrongScope = false;
  const resolved = await invoke(true);
  assert.equal(resolved.code, 0, resolved.err);
  assert.equal(
    await fs
      .readFile(rollout + ".langfuse", "utf8")
      .catch(() => ({ err: resolved.err, proofs, posts, observed: observed.size })),
    "synthetic-turn\n",
  );
  await assert.rejects(fs.readFile(job), { code: "ENOENT" });
  assert.equal(submissions, posts);

  // No programmatic opt-in: the legacy production-default hook is unchanged.
  const legacyRollout = join(logs, "legacy.jsonl");
  await fs.copyFile(rollout, legacyRollout);
  const beforeLegacyProof = proofs;
  const legacy = await invoke(false, false, { ...payload, transcript_path: legacyRollout });
  assert.equal(legacy.code, 0, legacy.err);
  assert.equal(await fs.readFile(legacyRollout + ".langfuse", "utf8"), "synthetic-turn\n");
  assert.ok(submissions > posts);
  assert.equal(proofs, beforeLegacyProof);
});
