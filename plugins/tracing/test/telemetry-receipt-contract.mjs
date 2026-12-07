import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
const { mayRepeatBatch, observeStored, summarizeReceipt } = await import(
  pathToFileURL(process.env.RECEIPT_JS)
);

const binding = {
  project: "local-synthetic",
  attempt: "synthetic-export",
  expected: [
    { traceId: "a".repeat(32), spanId: "1".repeat(16) },
    { traceId: "a".repeat(32), spanId: "2".repeat(16) },
  ],
};
const evidence = {
  project: binding.project,
  attempt: binding.attempt,
  source: "independent-storage",
  stored: binding.expected,
};

test("partial success is incomplete even after later hard or ambiguous responses", () => {
  for (const kind of ["rejected", "unknown", "not-submitted"]) {
    const r = summarizeReceipt(binding, [{ kind: "accepted", sent: 2, rejected: 1 }, { kind }]);
    assert.equal(r.state, "accepted-incomplete");
    assert.equal(r.partialRejections, 1);
    assert.equal(mayRepeatBatch(r), false);
  }
});

test("full response and zero-rejection warning both require independent storage proof", () => {
  for (const warning of [false, true]) {
    const r = summarizeReceipt(binding, [{ kind: "accepted", sent: 2, rejected: 0, warning }]);
    assert.equal(r.state, "awaiting-readback");
    assert.equal(r.warned, warning);
    assert.equal(mayRepeatBatch(r), false);
    assert.equal(observeStored(r, evidence).state, "verified-stored");
  }
});

test("wrong or incomplete readback cannot make a partial receipt complete", () => {
  const r = summarizeReceipt(binding, [{ kind: "accepted", sent: 2, rejected: 1 }]);
  for (const invalid of [
    { ...evidence, project: "wrong" },
    { ...evidence, attempt: "wrong" },
    { ...evidence, source: "intake" },
    { ...evidence, stored: [evidence.stored[0]] },
    {
      ...evidence,
      stored: [evidence.stored[0], { ...evidence.stored[1], spanId: "3".repeat(16) }],
    },
  ]) {
    assert.equal(observeStored(r, invalid), r);
  }
  assert.throws(
    () => observeStored(r, { ...evidence, stored: [evidence.stored[0], evidence.stored[0]] }),
    /duplicate/,
  );
  assert.equal(observeStored(r, evidence).state, "verified-stored");
  assert.equal(observeStored(r, evidence).partialRejections, 1);
});

test("accepted subset, uncertain response, hard refusal, and never submitted differ", () => {
  const onlyOne = summarizeReceipt(binding, [
    { kind: "accepted", sent: 1, rejected: 0 },
    { kind: "not-submitted" },
  ]);
  assert.equal(onlyOne.state, "accepted-incomplete");
  assert.equal(mayRepeatBatch(onlyOne), false);
  for (const [kind, state, replay] of [
    ["unknown", "delivery-unknown", false],
    ["rejected", "hard-rejected", false],
    ["not-submitted", "retryable-before-submit", true],
  ]) {
    const r = summarizeReceipt(binding, [{ kind }]);
    assert.equal(r.state, state);
    assert.equal(mayRepeatBatch(r), replay);
  }
});

test("invalid acknowledgement count, evidence identities or outcome fail closed", () => {
  assert.throws(
    () => summarizeReceipt(binding, [{ kind: "accepted", sent: 2, rejected: 3 }]),
    /invalid/,
  );
  assert.throws(
    () => summarizeReceipt(binding, [{ kind: "accepted", sent: 3, rejected: 0 }]),
    /unexpected/,
  );
  assert.throws(() => summarizeReceipt(binding, [{ kind: "anything" }]), /unrecognized/);
  assert.throws(
    () =>
      summarizeReceipt(
        { ...binding, expected: [{ traceId: "0".repeat(32), spanId: "1".repeat(16) }] },
        [{ kind: "unknown" }],
      ),
    /identity/,
  );
});
