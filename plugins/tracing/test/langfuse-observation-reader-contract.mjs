import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
const { createLangfuseObservationReader } = await import(
  pathToFileURL(process.env.OBSERVATION_READER_JS)
);

test("exact same-project projected HTTPS and UTC; fail closed on out-of-scope, duplicate, pagination, oversized and missing", async (t) => {
  const tmp = await fs.mkdtemp(join(tmpdir(), "synthetic-langfuse-get-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const key = join(tmp, "key.pem"),
    cert = join(tmp, "cert.pem");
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
      "/CN=synthetic",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      key,
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  const caPem = await fs.readFile(cert, "utf8");
  const caSha256 = createHash("sha256").update(caPem).digest("hex");
  const project = "synthetic-project",
    trace = "a".repeat(32),
    id = "1".repeat(16),
    identity = trace + ":" + id;
  const time = "2026-12-06T10:58:55.073Z";
  const binding = {
    project,
    batchId: "b".repeat(64),
    identities: [identity],
    startMillisById: { [identity]: Date.parse(time) },
  };
  const exact = {
    traceId: trace,
    id,
    projectId: project,
    startTime: time,
    parentObservationId: null,
  };
  const expectedRootHost = "synthetic-strix";
  let hostMode = false;
  const controls = [];
  let mode = "valid",
    observations = 0,
    projects = 0;
  const server = createServer({ key: await fs.readFile(key), cert: caPem }, (req, res) => {
    assert.equal(req.method, "GET");
    assert.equal(
      req.headers.authorization,
      "Basic " + Buffer.from("pk-test:sk-test").toString("base64"),
    );
    const u = new URL(req.url, "http://fixture");
    res.setHeader("Content-Type", "application/json");
    if (u.pathname === "/api/public/projects") {
      projects++;
      const data =
        mode === "project-mismatch"
          ? [{ id: "wrong" }]
          : mode === "multiple-projects"
            ? [{ id: project }, { id: "wrong" }]
            : [{ id: project }];
      res.end(JSON.stringify({ data }));
      return;
    }
    observations++;
    assert.equal(u.pathname, "/api/public/v2/observations");
    const search = Object.fromEntries(u.searchParams);
    const terms = JSON.parse(search.filter);
    const hostFilter = terms[1];
    if (hostMode) {
      search.filter = JSON.stringify([terms[0]]);
      if (hostFilter) {
        assert.deepEqual(hostFilter, {
          type: "stringObject",
          column: "metadata",
          key: "codex.host",
          operator: "=",
          value: hostFilter.value,
        });
        controls.push(hostFilter.value);
      }
    }
    assert.deepEqual(search, {
      traceId: trace,
      fields: "core",
      limit: "2",
      fromStartTime: "2026-12-06T10:58:54.073Z",
      toStartTime: "2026-12-06T10:58:56.073Z",
      filter: JSON.stringify([{ type: "string", column: "id", operator: "=", value: id }]),
    });
    let data = [exact],
      meta = { cursor: null };
    if (hostMode) {
      if (mode === "not-root") data = [{ ...exact, parentObservationId: "a".repeat(16) }];
      if (hostFilter) {
        if (mode === "host-400") {
          res.writeHead(400);
          res.end("{}");
          return;
        }
        if (mode === "host-ambiguous") {
          res.end(JSON.stringify({ data: [exact, exact], meta }));
          return;
        }
        if (mode === "host-ignored") data = [exact];
        else
          data =
            hostFilter.value === (mode === "host-wrong" ? "other-synthetic-host" : expectedRootHost)
              ? [exact]
              : [];
      }
    }
    switch (mode) {
      case "no-row":
        data = [];
        break;
      case "trace-mismatch":
        data = [{ ...exact, traceId: "c".repeat(32) }];
        break;
      case "observation-mismatch":
        data = [{ ...exact, id: "2".repeat(16) }];
        break;
      case "observation-project-mismatch":
        data = [{ ...exact, projectId: "wrong" }];
        break;
      case "observation-time-mismatch":
        data = [{ ...exact, startTime: "2026-12-06T10:58:57.073Z" }];
        break;
      case "duplicate":
        data = [exact, exact];
        break;
      case "overflow":
        res.end("x".repeat(4097));
        return;
      case "cursor":
        meta = { cursor: "not-followed" };
        break;
      case "content":
        data = [{ ...exact, input: "synthetic prohibited" }];
        break;
      case "empty":
        res.end();
        return;
      case "redirect":
        res.writeHead(302, { Location: "/never-follow" });
        res.end();
        return;
    }
    res.end(JSON.stringify({ data, meta }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `https://127.0.0.1:${server.address().port}`;
  const authority = {
    project,
    baseUrl: origin,
    publicKey: "pk-test",
    secretKey: "sk-test",
    trust: { origin, caPem, caSha256 },
  };
  const reader = createLangfuseObservationReader(authority);
  assert.throws(
    () =>
      createLangfuseObservationReader({
        ...authority,
        trust: { ...authority.trust, caSha256: "0".repeat(64) },
      }),
    /authority/,
  );
  await assert.rejects(reader({ ...binding, startMillisById: {} }), /time or ID/);
  await assert.rejects(reader({ ...binding, project: "unexpected" }), /binding/);
  assert.equal(projects, 0);
  assert.deepEqual(await reader(binding), {
    source: "independent-storage",
    batchId: binding.batchId,
    identities: [identity],
    project,
  });
  for (mode of ["project-mismatch", "multiple-projects"])
    await assert.rejects(reader(binding), /project authority/);
  assert.equal(observations, 1);
  mode = "no-row";
  assert.deepEqual((await reader(binding)).identities, []);
  for (mode of [
    "trace-mismatch",
    "observation-mismatch",
    "observation-project-mismatch",
    "observation-time-mismatch",
    "duplicate",
    "overflow",
    "cursor",
    "content",
    "empty",
    "redirect",
  ])
    await assert.rejects(reader(binding));
  assert.equal(observations, 12); // no follow-up request even on redirect/cursor
  hostMode = true;
  mode = "valid";
  const readHost = createLangfuseObservationReader({ ...authority, expectedRootHost });
  const native = { ...binding, nativeRoots: [identity] };
  assert.deepEqual((await readHost(native)).hostConfirmedRoots, [identity]);
  assert.deepEqual(controls, ["_codex_no_host_" + binding.batchId, expectedRootHost]);
  for (const [m, code] of [
    ["host-wrong", "host-not-confirmed"],
    ["host-ignored", "host-predicate-unsupported"],
    ["host-400", "host-predicate-unsupported"],
    ["host-ambiguous", "host-evidence-ambiguous"],
    ["not-root", "host-evidence-ambiguous"],
  ]) {
    mode = m;
    await assert.rejects(readHost(native), { code });
  }
  mode = "valid";
  const prior = controls.length;
  assert.deepEqual((await readHost(binding)).hostConfirmedRoots, []);
  assert.equal(controls.length, prior, "child-only batch must not query the host predicate");
});
