# Partial OTLP responses: source-only receipt contract

Run the dependency-free receipt test after compiling the single TypeScript file
with the repo's compiler:

```sh
out=$(mktemp -d)
pnpm exec tsc --strict --target ES2022 --module ESNext --outDir "$out" plugins/tracing/src/telemetry-receipt.ts
RECEIPT_JS="$out/telemetry-receipt.js" node --test plugins/tracing/test/telemetry-receipt-contract.mjs
```

A nonzero OTLP rejection count means accepted-incomplete, not delivered or
safe for resend. A successful response without rejections is pending readback
even when it includes a warning. Verify every expected trace and span ID on an
independently bound same-project storage reader before marking complete. Store
only typed status, counts, the project/attempt binding and stable identities,
not export bodies, auth headers, or receiver error text.

This is an unconnected state contract, not a change to the exporter, worker,
or rollout sidecar. Before wiring it, use a response-aware exporter rather
than parsing diagnostics, bind expected identities before the first request,
and use a durable attempt journal with an atomic transition. Worker recovery
must check held/in-flight receipts before any upload, including crash/restart
between partial acknowledgement and checkpoint persistence. A later hard
error must not erase a prior acceptance or permit whole-batch replay. Supply
an authorized read-only storage reader and test the crash boundaries against
an isolated receiver. No code here performs readback, starts retries, or
alters existing operational receipt semantics.

## Durable pre-send barrier

`AttemptJournal` is a standalone primitive for a future common Stop/Worker
submission function. Use an existing private owner-only journal directory,
derive an opaque key from the exact project/turn/batch identity, and bind it
to a SHA-256 digest of the immutable expected span set and serialised request.
Keep those fields in an independently durable, sensitive-data-free index; this
primitive stores digests only. Reserve an intent with `reserve`, then send only
when this invocation wins `claimSubmission`. The no-replace claim publishes
and syncs its barrier before returning. An intent alone is known unsubmitted;
a barrier without a response is **uncertain** even if the crash actually
happened before the socket send. Never replay it automatically. After an
authenticated structured partial response, call `recordPartial`; an unwritten
partial record after a crash still leaves the barrier in the unknown hold.
No receiver result makes the journal entry equivalent to verified storage.

Run the standalone process/crash tests on a POSIX filesystem with private
directory permissions and directory fsync:

```sh
out=$(mktemp -d)
pnpm exec tsc --strict --target ES2022 --module NodeNext --types node --outDir "$out" \
  plugins/tracing/src/{attempt-journal,telemetry-receipt}.ts
JOURNAL_JS="$out/attempt-journal.js" RECEIPT_JS="$out/telemetry-receipt.js" \
  node --test plugins/tracing/test/{attempt-journal-contract,telemetry-receipt-contract}.mjs
```

Neither the Stop hook nor the Worker calls this API yet. The current SDK does
not report structured partial acceptance to its ordinary success callback,
and the current pipeline can export multiple batches before the per-turn
checkpoint. Integration must identify those exact batches at the common
transport boundary, use this journal before sending, and prevent worker
resubmission after an ambiguous or partial response. No existing queue or
checkpoint is migrated by the primitives.
