import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { createServer } from "node:https";
import { createHash, X509Certificate } from "node:crypto";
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
  const clientKey = join(d, "client-key.pem"),
    clientRequest = join(d, "client.csr"),
    clientCert = join(d, "client-cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-new",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      "/CN=synthetic-client",
      "-keyout",
      clientKey,
      "-out",
      clientRequest,
    ],
    { stdio: "ignore" },
  );
  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      clientRequest,
      "-CA",
      caFile,
      "-CAkey",
      keyFile,
      "-set_serial",
      "5",
      "-days",
      "1",
      "-out",
      clientCert,
    ],
    { stdio: "ignore" },
  );
  const clientCertificatePem = await fs.readFile(clientCert, "utf8");
  const clientCertificateSha256 = createHash("sha256")
    .update(new X509Certificate(clientCertificatePem).raw)
    .digest("hex");
  const clientPrivateKey = await fs.readFile(clientKey, "utf8");
  const cwd = join(d, "work");
  const journal = join(d, "journal");
  const home = join(d, "home");
  const cd = join(home, ".codex");
  const logs = join(cd, "sessions", "2026", "12", "06");
  for (const dir of [cwd, journal, logs]) await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const rollout = join(logs, "rollout.jsonl");
  const job = join(d, "synthetic-job.json");
  const sessionId = "12345678-1234-1234-1234-123456789abc";
  const payload = {
    hook_event_name: "Stop",
    session_id: sessionId,
    turn_id: "synthetic-turn",
    transcript_path: rollout,
  };
  const timestamp = "2026-12-06T12:00:00.000Z";
  const ev = (type, payload) => ({ timestamp, type, payload });
  await fs.writeFile(
    rollout,
    [
      ev("session_meta", { id: sessionId, cli_version: "0.149.0" }),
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
  const parents = new Map();
  let storedHost = "synthetic-strix";
  let hostPredicates = 0;
  let submissions = 0;
  let baseTraces = 0,
    mediaRequests = 0;
  let mediaOnTrace = 0;
  const auth = "Basic " + Buffer.from("pk-lf-synthetic:sk-lf-synthetic").toString("base64");
  let proofs = 0;
  let wrongScope = false;
  const processTrace = (req, res, body) => {
    assert.equal(req.url, "/api/public/otel/v1/traces");
    assert.equal(req.headers.authorization, auth);
    assert.equal(req.headers["content-encoding"], "gzip");
    submissions++;
    const sent = JSON.parse(gunzipSync(body).toString("utf8"))
      .resourceSpans.flatMap((y) => y.scopeSpans)
      .flatMap((y) => y.spans)
      .map((y) => {
        const id = y.traceId + ":" + y.spanId;
        parents.set(id, y.parentSpanId ?? null);
        return id;
      });
    for (const id of sent) observed.add(id);
    for (const id of sent.slice(0, -1)) stored.add(id);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"partialSuccess":{"rejectedSpans":"1"}}');
  };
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
        const [{ value: id }, host] = JSON.parse(route.searchParams.get("filter"));
        const key = traceId + ":" + id;
        if (host) {
          hostPredicates++;
          assert.equal(parents.get(key), null);
          assert.equal(host.key, "codex.host");
        }
        sample = {
          data:
            stored.has(key) && (!host || host.value === storedHost)
              ? [
                  {
                    id,
                    traceId,
                    projectId: "synthetic-scope",
                    parentObservationId: parents.get(key),
                  },
                ]
              : [],
          meta: { cursor: null },
        };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(sample));
      return;
    }
    if (req.url.startsWith("/api/public/media")) {
      mediaRequests++;
      assert.equal(req.headers.authorization, auth);
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end("{}");
      return;
    }
    baseTraces++;
    processTrace(req, res, body);
  });
  const traceServer = createServer(
    {
      ...tls,
      ca: caPem,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
    },
    async (req, res) => {
      assert.equal(req.socket.getProtocol(), "TLSv1.3");
      assert.equal(
        createHash("sha256").update(req.socket.getPeerCertificate().raw).digest("hex"),
        clientCertificateSha256,
      );
      if (req.url.startsWith("/api/public/media")) {
        mediaOnTrace++;
        res.writeHead(404);
        res.end();
        return;
      }
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      processTrace(req, res, Buffer.concat(parts));
    },
  );
  await new Promise((resolve) => traceServer.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => traceServer.close(resolve)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `https://127.0.0.1:${server.address().port}`;
  const traceRoute = {
    origin: `https://127.0.0.1:${traceServer.address().port}`,
    project: "synthetic-scope",
    caPem,
    caSha256,
    clientCertificatePem,
    clientCertificateSha256,
    clientPrivateKey,
  };
  const start = BigInt(Date.parse(timestamp)) * 1_000_000n;
  const headerOf = async (transcript) =>
    createHash("sha256")
      .update((await fs.readFile(transcript, "utf8")).split("\n", 1)[0])
      .digest("hex");
  async function invoke(worker, approved = true, input = payload, route = traceRoute, mode) {
    const path = input.transcript_path;
    const headerSha = mode ? await headerOf(path) : null;
    const eligibility = !mode
      ? ""
      : `, eligibility: {
      readCurrent: async ({sessionId, transcriptPath}) => {
        const i = ++reads;
        const mode = ${JSON.stringify(mode)};
        const canonical = ${JSON.stringify(sessionId)};
        return {
          denied: mode === "denied" || (mode === "change" && i >= 5) ? [canonical] : [],
          enrolled: mode === "unenrolled" ? {} : {[canonical]: ${start}n + (mode === "early" ? 1n : 0n)},
          identity: mode === "missing" ? undefined : {
            sessionId,
            transcriptPath,
            lineage: mode === "fork" ? "fork-unknown" : "verified-original-unforked",
            originalStartUnixNano: ${start}n,
            headerSha256: mode === "mismatch" ? "0".repeat(64) : ${JSON.stringify(headerSha)}
          }
        };
      }
    }`;

    const wrapper = `
      import {runHook} from ${JSON.stringify(pathToFileURL(file).href)};
      let reads = 0;
      try {
        await runHook(${
          approved
            ? `{project:"synthetic-scope",expectedRootHost:"synthetic-strix",journalDirectory:${JSON.stringify(journal)}, monitorTrust:${JSON.stringify({ origin: base, caPem, caSha256 })}, traceRoute:${JSON.stringify(route)}${eligibility}}`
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
  {
    for (const mode of ["missing", "denied", "unenrolled", "early", "fork", "mismatch", "change"]) {
      const denied = await invoke(false, true, payload, traceRoute, mode);
      assert.equal(denied.code, 31, denied.err);
      assert.equal(submissions, 0);
      assert.equal(baseTraces, 0);
      assert.deepEqual(await fs.readdir(journal), []);
    }
    for (const mode of ["denied", "missing", "early"]) {
      const denied = await invoke(true, true, payload, traceRoute, mode);
      assert.equal(denied.code, 31, denied.err);
      await fs.access(job);
      await assert.rejects(fs.access(job + ".lock"), { code: "ENOENT" });
      await assert.rejects(fs.access(job + ".status"), { code: "ENOENT" });
    }
    const fork = join(logs, "fork.jsonl");
    await fs.writeFile(
      fork,
      (await fs.readFile(rollout, "utf8")).replace(
        '"cli_version"',
        '"forked_from_id":"test-fork","cli_version"',
      ),
    );
    const forkRejected = await invoke(
      false,
      true,
      { ...payload, transcript_path: fork },
      traceRoute,
      "good",
    );
    assert.equal(forkRejected.code, 31, forkRejected.err);
    assert.equal(submissions, 0);
  }
  for (const route of [
    { ...traceRoute, project: "wrong" },
    { ...traceRoute, caSha256: "0".repeat(64) },
    { ...traceRoute, clientCertificateSha256: "0".repeat(64) },
  ]) {
    const blocked = await invoke(false, true, payload, route);
    assert.equal(blocked.code, 31, blocked.err);
    assert.equal(submissions, 0);
  }
  wrongScope = true;
  const noAuthority = await invoke(false);
  assert.equal(noAuthority.code, 31, noAuthority.err);
  assert.equal(submissions, 0);
  wrongScope = false;
  const gateMode = "good";
  const first = await invoke(false, true, payload, traceRoute, gateMode);
  assert.equal(first.code, 31, first.err);
  const posts = submissions;
  assert.ok(posts > 0 && observed.size > stored.size);
  await assert.rejects(fs.readFile(rollout + ".langfuse"), { code: "ENOENT" });
  const repeatedStop = await invoke(false);
  assert.equal(repeatedStop.code, 31, repeatedStop.err);
  assert.equal(submissions, posts);
  const held = await invoke(true, true, payload, traceRoute, gateMode);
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
  storedHost = "wrong-synthetic-host";
  const wrongHost = await invoke(true);
  assert.equal(wrongHost.code, 0, wrongHost.err);
  assert.equal(JSON.parse(await fs.readFile(job + ".status", "utf8")).reason, "host-not-confirmed");
  await assert.rejects(fs.readFile(rollout + ".langfuse"), { code: "ENOENT" });
  assert.equal(submissions, posts);
  storedHost = "synthetic-strix";
  const resolved = await invoke(true, true, payload, traceRoute, gateMode);
  assert.equal(resolved.code, 0, resolved.err);
  assert.equal(
    await fs
      .readFile(rollout + ".langfuse", "utf8")
      .catch(() => ({ err: resolved.err, proofs, posts, observed: observed.size })),
    "synthetic-turn\n",
  );
  await assert.rejects(fs.readFile(job), { code: "ENOENT" });
  assert.equal(submissions, posts);

  assert.equal(baseTraces, 0);
  assert.equal(mediaOnTrace, 0);
  assert.ok(hostPredicates >= 2);
  const mediaRollout = join(logs, "media-only.jsonl");
  const media = ev("response_item", {
    type: "message",
    role: "user",
    content: [
      {
        type: "input_image",
        image_url:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=",
      },
    ],
  });
  const mediaEvents = (await fs.readFile(rollout, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  mediaEvents[0].payload.id = "synthetic-media-session";
  mediaEvents.splice(2, 0, media);
  await fs.writeFile(mediaRollout, mediaEvents.map((x) => JSON.stringify(x)).join("\n") + "\n");
  const triedMedia = await invoke(false, true, {
    ...payload,
    session_id: "synthetic-media-session",
    transcript_path: mediaRollout,
  });
  assert.equal(triedMedia.code, 31, triedMedia.err);
  assert.ok(mediaRequests > 0);
  assert.equal(mediaOnTrace, 0);
  assert.equal(baseTraces, 0);
  await assert.rejects(fs.readFile(mediaRollout + ".langfuse"), { code: "ENOENT" });

  // No programmatic opt-in: the legacy production-default hook is unchanged.
  const legacyRollout = join(logs, "legacy.jsonl");
  await fs.copyFile(rollout, legacyRollout);
  const beforeLegacyProof = proofs;
  const legacy = await invoke(false, false, { ...payload, transcript_path: legacyRollout });
  assert.equal(legacy.code, 0, legacy.err);
  assert.equal(await fs.readFile(legacyRollout + ".langfuse", "utf8"), "synthetic-turn\n");
  assert.ok(baseTraces > 0);
  assert.equal(mediaOnTrace, 0);
  assert.equal(proofs, beforeLegacyProof);
});
