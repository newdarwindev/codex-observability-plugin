// Source-only contract for a future response-aware exporter and readback bridge.
type State =
  | "retryable-before-submit"
  | "hard-rejected"
  | "delivery-unknown"
  | "accepted-incomplete"
  | "awaiting-readback"
  | "verified-stored";

export type Identity = { traceId: string; spanId: string };
export type Binding = {
  project: string;
  attempt: string;
  expected: readonly Identity[];
};

export type Batch =
  | { kind: "accepted"; sent: number; rejected: number; warning?: boolean }
  | { kind: "not-submitted" }
  | { kind: "rejected" }
  | { kind: "unknown" };

export type Receipt = {
  version: 1;
  binding: Binding;
  state: State;
  partialRejections: number;
  warned: boolean;
};

function matches(value: unknown, width: number): value is string {
  return (
    typeof value === "string" &&
    value.length === width &&
    /^[0-9a-f]+$/.test(value) &&
    /[1-9a-f]/.test(value)
  );
}

function identities(rows: readonly Identity[]): Set<string> {
  const result = new Set<string>();
  for (const row of rows) {
    if (!matches(row.traceId, 32) || !matches(row.spanId, 16)) {
      throw new Error("invalid telemetry evidence identity");
    }
    const key = row.traceId + ":" + row.spanId;
    if (result.has(key)) throw new Error("duplicate telemetry evidence identity");
    result.add(key);
  }
  return result;
}

export function summarizeReceipt(binding: Binding, batches: readonly Batch[]): Receipt {
  if (
    !binding.project ||
    !binding.attempt ||
    !identities(binding.expected).size ||
    !batches.length
  ) {
    throw new Error("incomplete telemetry receipt binding");
  }
  let full = 0;
  let partialRejections = 0;
  let submitted = 0;
  let unknown = false;
  let hard = false;
  let warned = false;
  for (const batch of batches) {
    switch (batch.kind) {
      case "accepted":
        if (
          !Number.isSafeInteger(batch.sent) ||
          !Number.isSafeInteger(batch.rejected) ||
          batch.sent < 1 ||
          batch.rejected < 0 ||
          batch.rejected > batch.sent
        ) {
          throw new Error("invalid OTLP acknowledgement counts");
        }
        full += batch.rejected === 0 ? 1 : 0;
        partialRejections += batch.rejected;
        submitted += batch.sent;
        warned ||= batch.warning === true;
        break;
      case "unknown":
        unknown = true;
        break;
      case "rejected":
        hard = true;
        break;
      case "not-submitted":
        break;
      default:
        throw new Error("unrecognized telemetry batch outcome");
    }
  }
  if (submitted > binding.expected.length) throw new Error("acknowledged unexpected span count");

  // Preserve a known partial even if a later request failed. Neither a
  // partially accepted response nor an ambiguous submission permits replay.
  let state: State;
  if (
    partialRejections > 0 ||
    (full > 0 && (unknown || hard || submitted !== binding.expected.length))
  ) {
    state = "accepted-incomplete";
  } else if (unknown) {
    state = "delivery-unknown";
  } else if (full > 0 && batches.every((b) => b.kind === "accepted")) {
    state = "awaiting-readback";
  } else if (hard) {
    state = "hard-rejected";
  } else {
    state = submitted > 0 ? "accepted-incomplete" : "retryable-before-submit";
  }
  return { version: 1, binding, state, partialRejections, warned };
}

export function mayRepeatBatch(receipt: Receipt): boolean {
  return (
    receipt.version === 1 &&
    receipt.state === "retryable-before-submit" &&
    receipt.partialRejections === 0
  );
}

export type Readback = {
  project: string;
  attempt: string;
  source: "independent-storage";
  stored: readonly Identity[];
};

/** Call only with trustworthy evidence from the dedicated storage reader. */
export function observeStored(receipt: Receipt, evidence: Readback): Receipt {
  if (
    receipt.version !== 1 ||
    !["accepted-incomplete", "awaiting-readback", "delivery-unknown"].includes(receipt.state) ||
    evidence.source !== "independent-storage" ||
    receipt.binding.project !== evidence.project ||
    receipt.binding.attempt !== evidence.attempt
  ) {
    return receipt;
  }
  const expected = identities(receipt.binding.expected);
  const actual = identities(evidence.stored);
  if (!expected.size || [...expected].some((id) => !actual.has(id))) return receipt;
  return { ...receipt, state: "verified-stored" };
}
