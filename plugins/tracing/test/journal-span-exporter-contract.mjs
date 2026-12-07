import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";

const { JournalSpanExporter } = await import(pathToFileURL(process.env.SPAN_EXPORTER_JS));
const { AttemptJournal } = await import(pathToFileURL(process.env.JOURNAL_JS));
const fakeAuth = "Basic " + Buffer.from("pk-lf-synthetic:sk-lf-synthetic").toString("base64");
const resource = {
  attributes: { "service.name": "synthetic-sdk" },
  getRawAttributes: () => Object.entries({ "service.name": "synthetic-sdk" }),
};
const scope = { name: "synthetic-scope", version: "1" };
function span(id) {
  return {
    spanContext: () => ({ traceId: "af".repeat(16), spanId: id, traceFlags: 1 }),
    status: { code: 0 },
    name: "synthetic-only",
    resource,
    instrumentationScope: scope,
    kind: 0,
    startTime: [1790000000, 0],
    endTime: [1790000000, 1000],
    attributes: { fixture: "synthetic" },
    events: [],
    links: [],
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}
const pair = [span("51".repeat(8)), span("52".repeat(8))];
const run = (exporter, spans) => new Promise((resolve) => exporter.export(spans, resolve));

test("exact pinned serializer and legacy wire parity, structured hold, and cross-instance overlap fencing", async (t) => {
  const d = await mkdtemp(join(tmpdir(), "synthetic-exporter-"));
  t.after(() => rm(d, { recursive: true, force: true }));
  const original = await readFile(process.env.PINNED_OTLP_FIXTURE_BUNDLE, "utf8");
  assert.equal(
    createHash("sha256").update(original).digest("hex"),
    "ae6dc5dd3e6ff5b2c2539a307ce6c8d6aadceb1aecfc4e73639815dd68fe05c4",
  );
  const boot = original.lastIndexOf("\nrunHook().catch(");
  assert.ok(boot > 0 && original.slice(boot).includes("export { runHook };"));
  // Read-only fixture extraction, never an install artifact: remove CLI bootstrap
  // and re-export the two exactly pinned SDK symbols to this isolated test.
  const fixture = join(d, "sdk-fixture.mjs");
  await writeFile(
    fixture,
    original.slice(0, boot) +
      "\nexport const PinnedSerializer=require_src$4().JsonTraceSerializer;" +
      "\nexport const PinnedLegacyExporter=require_OTLPTraceExporter().OTLPTraceExporter;\n",
  );
  const { PinnedSerializer, PinnedLegacyExporter } = await import(pathToFileURL(fixture));
  const observed = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.socket.remoteAddress, "127.0.0.1");
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/api/public/otel/v1/traces");
    assert.equal(req.headers.authorization, fakeAuth);
    assert.equal(req.headers["x-langfuse-ingestion-version"], "4");
    assert.equal(req.headers["content-type"], "application/json");
    assert.equal(req.headers["content-encoding"], "gzip");
    assert.equal(req.headers["user-agent"], "OTel-OTLP-Exporter-JavaScript/0.222.0");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    observed.push(gunzipSync(Buffer.concat(chunks)));
    if (observed.length === 4) return; // deterministically withhold reply to exercise deadline
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      observed.length === 2
        ? '{"partialSuccess":{"rejectedSpans":"1"}}'
        : observed.length === 3
          ? "x".repeat(70_000)
          : "{}",
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const legacy = new PinnedLegacyExporter({
    url: baseUrl + "/api/public/otel/v1/traces",
    headers: { Authorization: fakeAuth, "x-langfuse-ingestion-version": "4" },
    timeoutMillis: 15000,
    compression: "gzip",
  });
  assert.equal((await run(legacy, pair)).code, 0);
  await legacy.shutdown();
  const outcomes = [];
  const builtin = { baseUrl, publicKey: "pk-lf-synthetic", secretKey: "sk-lf-synthetic" };
  const open = () =>
    new JournalSpanExporter(
      PinnedSerializer,
      new AttemptJournal(d),
      "project-synthetic",
      builtin,
      (x) => outcomes.push(x),
    );
  const first = open();
  assert.equal((await run(first, pair)).code, 1); // Not verified storage.
  await first.shutdown();
  assert.deepEqual(observed[0], observed[1]);
  assert.deepEqual(outcomes, [{ kind: "acknowledged", rejected: 1, warned: false }]);
  const reopened = open();
  assert.equal((await run(reopened, [pair[1], pair[0]])).code, 1);
  assert.equal((await run(reopened, [pair[0], span("53".repeat(8))])).code, 1);
  assert.equal(observed.length, 2);
  assert.deepEqual(outcomes.slice(1), [{ kind: "held" }, { kind: "held" }]);
  const oversized = [span("54".repeat(8))];
  assert.equal((await run(reopened, oversized)).code, 1);
  assert.deepEqual(outcomes[3], { kind: "unknown" });
  assert.equal((await run(reopened, oversized)).code, 1);
  assert.equal(observed.length, 3);
  assert.deepEqual(outcomes[4], { kind: "held" });
  const silent = [span("55".repeat(8))];
  const start = performance.now();
  assert.equal((await run(reopened, silent)).code, 1);
  const duration = performance.now() - start;
  assert.ok(duration >= 14500 && duration < 18000, `unexpected timeout ${duration}ms`);
  assert.deepEqual(outcomes[5], { kind: "unknown" });
  assert.equal((await run(reopened, silent)).code, 1);
  assert.equal(observed.length, 4);
  assert.deepEqual(outcomes[6], { kind: "held" });
  await reopened.shutdown();
});
