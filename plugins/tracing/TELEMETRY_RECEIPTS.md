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
