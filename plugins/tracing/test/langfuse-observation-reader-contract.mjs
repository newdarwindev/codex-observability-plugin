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
  const exact = { traceId: trace, id, projectId: project, startTime: time };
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
    assert.deepEqual(Object.fromEntries(u.searchParams), {
      traceId: trace,
      fields: "core",
      limit: "2",
      fromStartTime: "2026-12-06T10:58:54.073Z",
      toStartTime: "2026-12-06T10:58:56.073Z",
      filter: JSON.stringify([{ type: "string", column: "id", operator: "=", value: id }]),
    });
    let data = [exact],
      meta = { cursor: null };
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
});
