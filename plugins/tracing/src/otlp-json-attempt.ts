// Standalone candidate for a response-aware transport; not installed or imported
// by Stop/Worker. The exact tracing bundle uses OTLP/HTTP JSON (gzip request).
import { createHash } from "node:crypto";
import type { AttemptJournal } from "./attempt-journal.js";

type Response = { status: number; contentType: string | undefined; body: string };
type Ack =
  | { kind: "acknowledged"; rejected: number; warned: boolean }
  | { kind: "unknown" }
  | { kind: "rejected" };

const UNKNOWN = { kind: "unknown" } as const;
const JSON_LIMIT = 64 * 1024;
const REQUEST_LIMIT = 16 * 1024 * 1024;

function object(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export function parseOtlpJsonAck(response: Response, sent: number): Ack {
  if (!Number.isSafeInteger(sent) || sent < 1) throw new Error("invalid span count");
  // Explicit nonretryable HTTP refusal from the already-bound receiver.
  // Timeouts, 429, 5xx and unexpected statuses are not safe-to-replay evidence.
  if (response.status !== 200) return response.status === 400 ? { kind: "rejected" } : UNKNOWN;
  if (
    response.contentType?.split(";", 1)[0].trim().toLowerCase() !== "application/json" ||
    Buffer.byteLength(response.body) > JSON_LIMIT
  )
    return UNKNOWN;
  try {
    const top = object(JSON.parse(response.body));
    if (!top || Object.keys(top).some((key) => key !== "partialSuccess")) return UNKNOWN;
    if (!Object.hasOwn(top, "partialSuccess")) {
      return { kind: "acknowledged", rejected: 0, warned: false };
    }
    const partial = object(top.partialSuccess);
    if (
      !partial ||
      Object.keys(partial).some((key) => key !== "rejectedSpans" && key !== "errorMessage")
    ) {
      return UNKNOWN;
    }
    const raw = partial.rejectedSpans ?? (Object.hasOwn(partial, "rejectedSpans") ? NaN : 0);
    const rejected =
      typeof raw === "string" && /^(0|[1-9][0-9]{0,15})$/.test(raw) ? Number(raw) : raw;
    if (
      typeof rejected !== "number" ||
      !Number.isSafeInteger(rejected) ||
      rejected < 0 ||
      rejected > sent ||
      (Object.hasOwn(partial, "errorMessage") && typeof partial.errorMessage !== "string")
    )
      return UNKNOWN;
    return {
      kind: "acknowledged",
      rejected,
      warned: typeof partial.errorMessage === "string" && partial.errorMessage.length > 0,
    };
  } catch {
    return UNKNOWN;
  }
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function validId(value: unknown, len: number): value is string {
  return (
    typeof value === "string" &&
    value.length === len &&
    /^[0-9a-f]+$/.test(value) &&
    /[1-9a-f]/.test(value)
  );
}

export type BoundOtlpJson = Readonly<{
  key: string;
  binding: string;
  payload: string;
  spans: readonly string[];
  nativeRoots: readonly string[];
  startMillisById: Readonly<Record<string, number>>;
}>;

export function bindOtlpJson(
  project: string,
  attempt: string,
  ordinal: number,
  payload: string,
): BoundOtlpJson {
  if (
    !project ||
    !attempt ||
    !Number.isSafeInteger(ordinal) ||
    ordinal < 0 ||
    Buffer.byteLength(payload) > REQUEST_LIMIT
  )
    throw new Error("invalid OTLP batch binding");
  // Project and attempt are opaque identifiers. Only digests are persisted by
  // the journal; the payload string itself must never be logged or persisted.
  const identities = new Set<string>();
  const nativeRoots: string[] = [];
  const startMillisById: Record<string, number> = {};
  const root = object(JSON.parse(payload));
  if (!Array.isArray(root?.resourceSpans)) throw new Error("invalid OTLP trace body");
  for (const resource of root.resourceSpans) {
    if (!Array.isArray(resource?.scopeSpans)) throw new Error("invalid OTLP resource spans");
    for (const scope of resource.scopeSpans) {
      if (!Array.isArray(scope?.spans)) throw new Error("invalid OTLP scope spans");
      for (const span of scope.spans) {
        if (!validId(span?.traceId, 32) || !validId(span?.spanId, 16)) {
          throw new Error("invalid OTLP span identity");
        }
        const id = span.traceId + ":" + span.spanId;
        if (identities.has(id)) throw new Error("duplicate OTLP span identity");
        identities.add(id);
        if (span.parentSpanId == null || span.parentSpanId === "") nativeRoots.push(id);
        const nanos: unknown = span.startTimeUnixNano;
        if (typeof nanos === "string" && /^[0-9]{18,20}$/.test(nanos)) {
          const ms = Number(BigInt(nanos) / 1_000_000n);
          if (ms >= 946684800000 && ms < 4102444800000) startMillisById[id] = ms;
        }
      }
    }
  }
  if (!identities.size) throw new Error("empty OTLP export batch");
  const spans = Object.freeze([...identities].sort());
  const key = digest(JSON.stringify([project, attempt, ordinal]));
  const binding = digest(JSON.stringify([key, digest(payload), spans]));
  return Object.freeze({
    key,
    binding,
    payload,
    spans,
    nativeRoots: Object.freeze(nativeRoots.sort()),
    startMillisById: Object.freeze(startMillisById),
  });
}

type Result = Ack | { kind: "held" };

/** Forward an immutable string once with a caller-supplied, nonretrying sender.
 * The dispatch owner must supply an exact-route sender that neither retries nor
 * follows redirects, and must establish that its receiver/project is authorized.
 * This function knows nothing about endpoints, auth, gzip, or live admission.
 */
export async function submitBoundOtlpJson(
  journal: AttemptJournal,
  project: string,
  attempt: string,
  ordinal: number,
  payload: string,
  forwardOnce: (payload: string) => Promise<Response>,
  checkEligibility?: () => Promise<void>,
): Promise<Result> {
  const batch = bindOtlpJson(project, attempt, ordinal, payload);
  if (checkEligibility) await checkEligibility();
  await journal.reserve(batch.key, batch.binding);
  if (checkEligibility) await checkEligibility();
  if (!(await journal.claimSubmission(batch.key, batch.binding))) return { kind: "held" };
  let result: Ack;
  try {
    if (checkEligibility) await checkEligibility();
    result = parseOtlpJsonAck(await forwardOnce(batch.payload), batch.spans.length);
  } catch {
    return UNKNOWN;
  }
  if (result.kind === "acknowledged" && result.rejected > 0) {
    await journal.recordPartial(batch.key, batch.binding);
  }
  return result;
}
