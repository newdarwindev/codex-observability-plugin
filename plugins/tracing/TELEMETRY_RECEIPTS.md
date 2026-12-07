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

In the default CLI path neither Stop nor Worker calls this API. The legacy SDK does
not report structured partial acceptance to its ordinary success callback,
and the current pipeline can export multiple batches before the per-turn
checkpoint. Integration must identify those exact batches at the common
transport boundary, use this journal before sending, and prevent worker
resubmission after an ambiguous or partial response. No existing queue or
checkpoint is migrated by the primitives.

## Structured OTLP/HTTP JSON seam

`otlp-json-attempt.ts` accepts the serialized OTLP/HTTP JSON used by the
tracing 0.4.13 exporter, binds its exact JSON bytes and extracted trace/span
identities to one diagnostic-free journal key, and accepts an injected
single-attempt sender. Nonzero structured `partialSuccess.rejectedSpans`
is persisted as a partial hold. A zero-rejection warning is separate from
partial rejection. Missing, malformed, unsupported, or ambiguous responses
do not authorize another send. A prior claim always blocks a second send;
changing the body under the same key is a binding error. A full acknowledgement
does not persist verified storage and leaves the conservative submission
barrier in place.

The bundled `@opentelemetry/exporter-trace-otlp-http` 0.222.0 builds its
transport and logging-only partial handler internally. Its public exporter
config/callback cannot supply the outbound serialized bytes or the structured
response to a caller. No private SDK internals or diagnostic log interception
are used here. To wire the seam, inject a reviewed single-attempt implementation
at the existing public `SpanExporter` boundary, with the pinned serializer,
exact route/auth/timeout/gzip policies, bounded response reads, and a stable
persisted batch index shared by Stop and Worker. Validate live compatibility
separately; the prototype is not a production sender. Only OTLP JSON is
accepted here because it is the verified encoding of this exact exporter;
protobuf fails closed.

The loopback synthetic test compares decompressed upload bytes, simulates a
partial acknowledgement, a lost response, and full acceptance, and then
verifies that each duplicate call is held without a second request. Run it
only in an isolated loopback network namespace, with `OTLP_JSON_JS` bound to
the compiled `otlp-json-attempt.js`; no service credentials are needed.

## Opt-in SpanExporter candidate

`JournalSpanExporter` implements the public callback seam and takes a pinned
serializer, existing private journal, explicitly bound project/receiver, and
typed outcome listener. Use the package-root `JsonTraceSerializer` from
`@opentelemetry/otlp-transformer@0.222.0` (already the legacy exporter's locked
dependency). The programmatic opt-in uses this direct pinned import; it does not use
the adapter in the legacy CLI path. The contract test exposes precisely
that symbol and the legacy exporter from a hash-verified release fixture with
CLI startup removed; use the exact 0.4.13 fixture referenced in the test,
not the working installation or any real sessions.

The synthetic receiver observes equality of the decompressed request bytes,
and the same POST path, Basic authentication shape, OTLP JSON/gzip headers,
ingestion version and SDK user-agent. The adapter uses one direct request,
does not follow redirects or retry, keeps normal TLS verification, enforces a
15-second end-to-end deadline, and bounds the response at 64 KiB. These are
deliberately conservative constraints, not API compatibility evidence for a
particular live collector. Opaque per-span claims also hold changed batching
or order after a submission. A crash/conflict can hold spans never submitted,
which requires reconciliation; this prototype chooses that over replay.

A production Stop/Worker bootstrap must not opt in without a typed,
independent, durable checkpointing path. The ordinary SDK callback is
intentionally non-success even for full intake acknowledgement, while the
typed listener exposes the precise acceptance result. This prevents an
accidental success checkpoint if code still relies solely on SDK flush.

## Default-off Stop and Worker proof

The programmatic `runHook(approved)` path is opt-in only: the CLI invokes
`runHook()`, and no environment/config switch enables verified export. Provide
one shared private journal, an authorized project scope, and an independently
authorized storage reader. The programmatic Stop exports synchronously; it
will not spawn a detached worker that cannot inherit the approved reader.
The programmatic Worker accepts an existing exact job, holds it without retry
when verification is pending, and removes it only on completed verification.

An SDK progress acknowledgement on this path lets conversion finish without
rewriting root-span content after an intake rejection. It is not a delivery
receipt: `verifiedTurnCheckpoint` requires every emitted batch to have exact
same-scope independent storage evidence before the original turn sidecar is
marked. A reconstructed batch can be reconciled only if its complete serialized
digest matches a previously submitted durable journal record. The checkpoint
can therefore hold if restart changes the batch bytes or boundaries. Neither
the reader nor an operational bootstrap is shipped; production route/auth
and media handling, journal lifecycle, status migration, and end-to-end
storage readback still require separate qualification.

The temporary built-bundle test exercises the actual programmatic Stop and
Worker in separate processes with a shared synthetic journal and a fake
storage endpoint independent of intake's acknowledgement. A partial response,
a repeated Stop, held Workers, and wrong-project evidence cannot mark the
turn. Supplying the complete set in the correct project resolves it without a
second POST. The extra fixture with no opt-in runs the unchanged legacy path.
Build only into a temporary output directory for this test and pass
`VERIFIED_HOOK_FIXTURE_BUNDLE` as its test input, never as an install artifact.

## Exact read-only Langfuse observations adapter

The programmatic opt-in can supply `monitorTrust` (the existing authorized
HTTPS origin plus CA PEM and its approved SHA-256), rather than a reader
callback. The shared Stop/Worker setup constructs a state-less HTTPS reader
from the already bound configured project authority. It checks that the
authenticated project response names exactly one matching project; it does
not select a project from trace input or discover credentials. No default CLI
switch, installer, read proxy, additional authority or credential is added.

Observations are read by prevalidated exact trace and observation IDs, using
`fields=core` and an exact equality filter, a two-second UTC window around
the serialized span timestamp, and a limit of two to detect duplicates.
Maximums are 64 requested IDs, four concurrent GETs, 3.5 seconds per reader
invocation and 4 KiB per observation response. Redirects, cursors, oversized
or malformed bodies, unexpected identity/scope/time, and payload fields
fail closed. Missing rows stay unverified. The only returned evidence is the
approved project/batch binding and exact stored identities. This does not
qualify a production cutover or change admission, consent, media handling,
retention, or uploader configuration.

The sealed fake-TLS tests use a freshly generated disposable issuer, check
query/header/body/response boundaries, and exercise actual programmatic
Stop and Worker through the HTTPS reader. No certificate or generated
bundle is committed.

## Explicit traces-only split

The verified programmatic path may additionally supply a `traceRoute` bound to
the same exact approved project. It specifies a separate HTTPS **origin** for
the fixed OTLP trace path, plus the already approved CA and client-leaf
fingerprints and supplied TLS material. The traces-only path uses TLS 1.3 with
hostname verification and presents only that client leaf. A mismatched project,
CA digest, or leaf fingerprint fails closed. The existing base monitor's
singleton project check runs before any separate-route submission claim.
The base URL used by independent storage readback and the existing media API
does not change. The default CLI, no-split verified path and legacy media
handling are unchanged. No fallback redirects or new bearer credentials are
introduced; all material is supplied only by an explicit programmatic caller.
Production admission parity and the approval to deploy remain independent.

The two-origin synthetic test checks exact TLS/mTLS identity, no base trace
POSTs when split, and no media requests at the traces-only receiver. A real
synthetic one-pixel media event goes to the unchanged base API and its failure
does not mark the turn complete. It also verifies media/readback routing and
unchanged default behavior without installing the candidate.

## Optional root host proof

The existing lab pins Langfuse 4.70.1. Its
[v4.70.1 v2 route](https://raw.githubusercontent.com/langfuse/langfuse/v4.70.1/web/src/pages/api/public/v2/observations/index.ts)
forwards advanced filters under the authenticated project, and its
[versioned query schema](https://raw.githubusercontent.com/langfuse/langfuse/v4.70.1/web/src/features/public-api/types/observations.ts)
accepts the events-table filter. The [public API contract](https://langfuse.com/docs/api-and-data-platform/features/public-api#observations-filters)
defines metadata key equality using `stringObject`.

A separately explicit `expectedRootHost` on the opt-in monitor path strengthens
the turn checkpoint: all submitted IDs must still be independently stored,
and exactly one physically root observation must also pass attribution. The
root query first validates the exact ID, project, trace and physical root in
the existing core-only projection. It then requires no match for an impossible
hostname-filter control and an exact match for `metadata["codex.host"] =
expectedRootHost` in the same window. Child spans are not queried for host.
The reader never asks for or returns metadata or payload content.

A predicate rejected by the API or apparently ignored by the control records
`host-predicate-unsupported`; ambiguous rows or invalid physical root records
`host-evidence-ambiguous`; an unconfirmed expected match records
`host-not-confirmed`. None can complete a turn or permit replay. An
externally-parented turn without a verified physical root holds when this
gate is requested. No installed or running service enables this option;
support of the exact production instance and live ingest remain separate
from the pinned-source and fake-HTTPS proof.
