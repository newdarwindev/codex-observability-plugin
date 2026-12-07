import type { HookInput, RolloutLine } from "./types.js";

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const validNanos = (value: unknown): value is bigint =>
  typeof value === "bigint" && value > 0n && value < 2n ** 63n;

type Reason =
  | "policy-unavailable"
  | "policy-invalid"
  | "session-ineligible"
  | "session-denied"
  | "session-unenrolled"
  | "lineage-unresolved"
  | "original-start-before-cutoff"
  | "identity-mismatch";

export class SessionEligibilityError extends Error {
  constructor(readonly code: Reason) {
    super("conversation eligibility held: " + code);
  }
}

function hold(code: Reason): never {
  throw new SessionEligibilityError(code);
}

export type EligibilityPolicySnapshot = Readonly<{
  enrolled: Readonly<Record<string, bigint>>;
  denied: readonly string[];
  identity?: Readonly<{
    sessionId: string;
    transcriptPath: string;
    headerSha256: string;
    originalStartUnixNano: bigint;
    lineage: "verified-original-unforked";
  }>;
}>;

export type SessionEligibility = Readonly<{
  /** Injected trusted owner-approved authority, not mtime or hook metadata alone.
   * Read current persistent policy and independently attested original identity.
   * The provider must fail closed if freshness, lineage or evidence is unresolved.
   */
  readCurrent: (
    query: Readonly<{ sessionId: string; transcriptPath: string }>,
  ) => Promise<EligibilityPolicySnapshot>;
}>;

export type SessionGate = {
  check: () => Promise<void>;
  validateLoaded: (header: RolloutLine | undefined, headerSha256: string | undefined) => void;
  validateTurnStart: (millis: number) => void;
  holdReason: () => SessionEligibilityError | undefined;
};

export async function bindSessionEligibility(
  policy: SessionEligibility,
  input: HookInput,
): Promise<SessionGate> {
  const { session_id: sessionId, transcript_path: transcriptPath } = input;
  if (
    typeof sessionId !== "string" ||
    !UUID.test(sessionId) ||
    typeof transcriptPath !== "string" ||
    !transcriptPath.startsWith("/") ||
    transcriptPath.includes("\0")
  )
    hold("session-ineligible");
  const query = Object.freeze({ sessionId, transcriptPath });
  if (typeof policy.readCurrent !== "function") hold("policy-unavailable");
  const read = policy.readCurrent.bind(policy);
  let cutoff: bigint;
  let prior: { headerSha256: string; originalStartUnixNano: bigint } | undefined;
  let failure: SessionEligibilityError | undefined;
  let earliestLoadedTurn: bigint | undefined;
  const check = async () => {
    if (failure) throw failure;
    try {
      const snapshot = await Promise.resolve()
        .then(() => read(query))
        .catch(() => hold("policy-unavailable"));
      if (
        !snapshot ||
        !Array.isArray(snapshot.denied) ||
        snapshot.denied.some((value) => typeof value !== "string" || !UUID.test(value)) ||
        !snapshot.enrolled ||
        Array.isArray(snapshot.enrolled) ||
        typeof snapshot.enrolled !== "object" ||
        Object.entries(snapshot.enrolled).some(
          ([id, value]) => !UUID.test(id) || !validNanos(value),
        )
      )
        hold("policy-invalid");
      if (snapshot.denied.includes(sessionId)) hold("session-denied");
      if (!Object.hasOwn(snapshot.enrolled, sessionId)) hold("session-unenrolled");
      const identity = snapshot.identity;
      if (!identity || identity.lineage !== "verified-original-unforked")
        hold("lineage-unresolved");
      if (
        identity.sessionId !== sessionId ||
        identity.transcriptPath !== transcriptPath ||
        typeof identity.headerSha256 !== "string" ||
        !SHA256.test(identity.headerSha256) ||
        !validNanos(identity.originalStartUnixNano)
      )
        hold("identity-mismatch");
      if (
        prior &&
        (prior.headerSha256 !== identity.headerSha256 ||
          prior.originalStartUnixNano !== identity.originalStartUnixNano)
      )
        hold("identity-mismatch");
      cutoff = snapshot.enrolled[sessionId];
      if (
        identity.originalStartUnixNano < cutoff ||
        (earliestLoadedTurn !== undefined && earliestLoadedTurn < cutoff)
      ) {
        hold("original-start-before-cutoff");
      }
      prior = {
        headerSha256: identity.headerSha256,
        originalStartUnixNano: identity.originalStartUnixNano,
      };
    } catch (error) {
      failure ??=
        error instanceof SessionEligibilityError
          ? error
          : new SessionEligibilityError("policy-invalid");
      throw failure;
    }
  };
  await check();
  return {
    check,
    holdReason: () => failure,
    validateLoaded: (header, headerSha256) => {
      const payload = header?.payload;
      if (
        header?.type !== "session_meta" ||
        !payload ||
        !("id" in payload) ||
        payload.id !== sessionId ||
        headerSha256 !== prior?.headerSha256
      )
        hold("identity-mismatch");
      if (
        [
          "forked_from_id",
          "forked_from",
          "parent_thread_id",
          "subagent_history_start_ordinal",
        ].some((key) => (payload as Record<string, unknown>)[key] != null) ||
        ("thread_source" in payload && payload.thread_source === "subagent") ||
        ("history_mode" in payload && payload.history_mode === "paginated")
      )
        hold("lineage-unresolved");
    },
    validateTurnStart: (millis) => {
      if (!Number.isSafeInteger(millis) || millis <= 0) hold("identity-mismatch");
      const nano = BigInt(millis) * 1_000_000n;
      if (nano < cutoff) hold("original-start-before-cutoff");
      if (earliestLoadedTurn === undefined || nano < earliestLoadedTurn) earliestLoadedTurn = nano;
    },
  };
}
