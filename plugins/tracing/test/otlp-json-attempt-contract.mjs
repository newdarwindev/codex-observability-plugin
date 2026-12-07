import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
const { bindOtlpJson, parseOtlpJsonAck, submitBoundOtlpJson } = await import(
  pathToFileURL(process.env.OTLP_JSON_JS)
);
const { AttemptJournal } = await import(pathToFileURL(process.env.JOURNAL_JS));
const body = JSON.stringify({
  resourceSpans: [
    {
      scopeSpans: [
        {
          spans: [
            { traceId: "af".repeat(16), spanId: "51".repeat(8), name: "synthetic-root" },
            { traceId: "af".repeat(16), spanId: "52".repeat(8), name: "synthetic-child" },
          ],
        },
      ],
    },
  ],
});

function response(body, status = 200, contentType = "application/json") {
  return { body, status, contentType };
}

test("OTLP JSON accepts proto int64 string and numeric counts; warning is distinct", () => {
  assert.deepEqual(parseOtlpJsonAck(response("{}"), 2), {
    kind: "acknowledged",
    rejected: 0,
    warned: false,
  });
  for (const count of [1, "1"]) {
    assert.deepEqual(
      parseOtlpJsonAck(response(JSON.stringify({ partialSuccess: { rejectedSpans: count } })), 2),
      { kind: "acknowledged", rejected: 1, warned: false },
    );
  }
  assert.deepEqual(
    parseOtlpJsonAck(
      response('{"partialSuccess":{"rejectedSpans":"0","errorMessage":"synthetic"}}'),
      2,
    ),
    { kind: "acknowledged", rejected: 0, warned: true },
  );
});

test("ambiguous, malformed, unsupported or out-of-bounds responses cannot acknowledge", () => {
  for (const reply of [
    response("", 200),
    response("{}", 200, "application/x-protobuf"),
    response("{}", 503),
    response("{}", 429),
    response("{}", 204),
    response('{"partialSuccess":null}'),
    response('{"partialSuccess":{"rejectedSpans":"3"}}'),
    response('{"partialSuccess":{"rejectedSpans":"-1"}}'),
    response('{"partialSuccess":{"rejectedSpans":null}}'),
    response('{"partialSuccess":{"rejectedSpans":0.75}}'),
    response('{"partialSuccess":{"errorMessage":false}}'),
    response('{"partialSuccess":{"errorMessage":"' + "x".repeat(65536) + '"}}'),
  ])
    assert.deepEqual(parseOtlpJsonAck(reply, 2), { kind: "unknown" });
  assert.deepEqual(parseOtlpJsonAck(response("{}", 400), 2), { kind: "rejected" });
});

test("sealed payload is exact, duplicate identities reject, stable key detects substitution", () => {
  const b = bindOtlpJson("synthetic", "turn", 0, body);
  const altered = bindOtlpJson("synthetic", "turn", 0, body + " ");
  assert.equal(b.key, altered.key);
  assert.notEqual(b.binding, altered.binding);
  assert.equal(b.payload, body);
  assert.throws(() => {
    b.spans.push("unexpected");
  }, TypeError);
  assert.throws(
    () => bindOtlpJson("synthetic", "turn", 0, body.replace("52".repeat(8), "51".repeat(8))),
    /duplicate/,
  );
});

test("loopback receiver verifies exact gzip JSON; partial, lost or full reply never sends twice", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "synthetic-otlp-json-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const journal = new AttemptJournal(directory);
  let requestCount = 0;
  const server = createServer(async (req, res) => {
    assert.equal(req.socket.remoteAddress, "127.0.0.1");
    assert.equal(req.headers["content-encoding"], "gzip");
    const blocks = [];
    for await (const b of req) blocks.push(b);
    assert.equal(gunzipSync(Buffer.concat(blocks)).toString("utf8"), body);
    requestCount++;
    if (req.url === "/lost") return res.destroy();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(req.url === "/partial" ? '{"partialSuccess":{"rejectedSpans":"1"}}' : "{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  for (const [mode, kind, rejected, state] of [
    ["partial", "acknowledged", 1, "accepted-incomplete"],
    ["lost", "unknown", undefined, "submission-uncertain"],
    ["full", "acknowledged", 0, "submission-uncertain"],
  ]) {
    const send = async (payload) => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/${mode}`, {
        method: "POST",
        redirect: "error",
        body: gzipSync(payload),
        headers: { "Content-Type": "application/json", "Content-Encoding": "gzip" },
      });
      return response(await res.text(), res.status, res.headers.get("content-type"));
    };
    const res = await submitBoundOtlpJson(journal, "synthetic", mode, 0, body, send);
    assert.equal(res.kind, kind);
    assert.equal(res.rejected, rejected);
    const batch = bindOtlpJson("synthetic", mode, 0, body);
    assert.equal(await journal.read(batch.key, batch.binding), state);
    assert.deepEqual(await submitBoundOtlpJson(journal, "synthetic", mode, 0, body, send), {
      kind: "held",
    });
    await assert.rejects(
      submitBoundOtlpJson(journal, "synthetic", mode, 0, body + " ", send),
      /binding mismatch/,
    );
  }
  assert.equal(requestCount, 3);
});
