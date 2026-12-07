// Source-only SpanExporter adapter. Existing Stop/Worker configuration does not import it.
import { createHash, X509Certificate } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { gzipSync } from "node:zlib";
import type { AttemptJournal } from "./attempt-journal.js";
import { RootHostEvidenceError } from "./langfuse-observation-reader.js";
import { bindOtlpJson, submitBoundOtlpJson } from "./otlp-json-attempt.js";

type Serializer<T> = { serializeRequest(spans: T[]): Uint8Array | undefined };
type Outcome = Awaited<ReturnType<typeof submitBoundOtlpJson>>;
type ExportResult = { code: 0 | 1; error?: Error };
export type ReadbackBinding = Readonly<{
  project: string;
  batchId: string;
  identities: readonly string[];
  startMillisById: Readonly<Record<string, number>>;
  nativeRoots?: readonly string[];
}>;
type ReadbackEvidence = Readonly<{
  project: string;
  batchId: string;
  identities: readonly string[];
  source: "independent-storage";
  hostConfirmedRoots?: readonly string[];
}>;
export type IndependentReadback = (binding: ReadbackBinding) => Promise<ReadbackEvidence>;
export type SeparateTraceRoute = Readonly<{
  project: string;
  origin: string;
  caPem: string;
  caSha256: string;
  clientCertificatePem: string;
  clientCertificateSha256: string;
  clientPrivateKey: string;
}>;
type ReceiverConfig = {
  baseUrl: string;
  publicKey: string;
  secretKey: string;
  traceRoute?: SeparateTraceRoute;
  verifyTraceAuthority?: () => Promise<void>;
};
const REQUEST_LIMIT = 16 * 1024 * 1024;
const RESPONSE_LIMIT = 64 * 1024;
const TIMEOUT_MS = 15_000;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeSender(config: ReceiverConfig, project: string) {
  const separate = config.traceRoute;
  let tls = {};
  if (separate) {
    const origin = new URL(separate.origin);
    if (
      origin.protocol !== "https:" ||
      origin.origin !== separate.origin ||
      origin.origin === new URL(config.baseUrl).origin ||
      separate.project !== project ||
      digest(separate.caPem) !== separate.caSha256 ||
      createHash("sha256")
        .update(new X509Certificate(separate.clientCertificatePem).raw)
        .digest("hex") !== separate.clientCertificateSha256 ||
      !separate.clientPrivateKey
    )
      throw new Error("unverified separate trace route");
    tls = {
      ca: separate.caPem,
      cert: separate.clientCertificatePem,
      key: separate.clientPrivateKey,
      minVersion: "TLSv1.3",
      maxVersion: "TLSv1.3",
      rejectUnauthorized: true,
    };
  }
  const url = new URL(
    (separate?.origin ?? config.baseUrl).replace(/\/$/, "") + "/api/public/otel/v1/traces",
  );
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith("/api/public/otel/v1/traces") ||
    !config.publicKey ||
    !config.secretKey
  ) {
    throw new Error("invalid OTLP receiver binding");
  }
  const auth = Buffer.from(config.publicKey + ":" + config.secretKey).toString("base64");
  return (
    payload: string,
  ): Promise<{ status: number; contentType: string | undefined; body: string }> => {
    const compressed = gzipSync(payload);
    return new Promise((resolve, reject) => {
      const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
      const req = transport(
        url,
        {
          ...tls,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Encoding": "gzip",
            "Content-Length": compressed.length,
            Authorization: "Basic " + auth,
            "x-langfuse-ingestion-version": "4",
            "User-Agent": "OTel-OTLP-Exporter-JavaScript/0.222.0",
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > RESPONSE_LIMIT) {
              res.destroy(new Error("OTLP response exceeded bound"));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            clearTimeout(timer);
            try {
              const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
              resolve({
                status: res.statusCode ?? 0,
                contentType: res.headers["content-type"],
                body,
              });
            } catch {
              reject(new Error("invalid OTLP response encoding"));
            }
          });
          res.on("error", () => {
            clearTimeout(timer);
            reject(new Error("OTLP response unavailable"));
          });
        },
      );
      const timer = setTimeout(() => req.destroy(new Error("OTLP response timed out")), TIMEOUT_MS);
      req.on("error", () => {
        clearTimeout(timer);
        reject(new Error("OTLP transport unavailable"));
      });
      req.end(compressed);
    });
  };
}

/** Structurally implements the public SpanExporter seam.
 * Explicit construction opts in. The caller must supply a pinned OTLP JSON
 * serializer and a stable authorized receiver/project scope. Every outcome
 * remains non-success to the SDK callback unless an injected independent
 * storage reader proves that exact submitted batch. No reader is built in.
 */
export class JournalSpanExporter<T> {
  private pending: Promise<void> = Promise.resolve();
  private closed = false;
  private unverified = false;
  private verifiedBatches = 0;
  private verifiedRoots = new Set<string>();
  private hostFailure?: RootHostEvidenceError;
  private readonly sender: ReturnType<typeof makeSender>;
  private readonly verifyTraceAuthority?: () => Promise<void>;
  private authorized = false;

  constructor(
    private readonly serializer: Serializer<T>,
    private readonly journal: AttemptJournal,
    private readonly project: string,
    receiver: ReceiverConfig,
    private readonly observe: (outcome: Outcome) => void,
    private readonly readback?: IndependentReadback,
    // Only the mandatory per-turn checkpoint may consume this progress-only
    // callback. Failing early would change the final root span on recovery.
    private readonly requireTurnCheckpoint = false,
    private readonly requireRootHost = false,
    private readonly checkEligibility?: () => Promise<void>,
  ) {
    if (!project || (receiver.traceRoute && !receiver.verifyTraceAuthority)) {
      throw new Error("missing OTLP project binding");
    }
    this.verifyTraceAuthority = receiver.verifyTraceAuthority;
    this.sender = makeSender(receiver, project);
  }

  export(spans: T[], callback: (result: ExportResult) => void): void {
    if (this.closed) {
      callback({ code: 1, error: new Error("OTLP exporter is closed") });
      return;
    }
    const work = async (): Promise<void> => {
      let verified = false;
      try {
        if (this.checkEligibility) await this.checkEligibility();
        if (this.verifyTraceAuthority && !this.authorized) {
          await this.verifyTraceAuthority();
          this.authorized = true;
        }
        const serialized = this.serializer.serializeRequest(spans);
        if (!serialized?.byteLength || serialized.byteLength > REQUEST_LIMIT) {
          throw new Error("invalid serialized OTLP batch");
        }
        const payload = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          serialized,
        );
        const identities = bindOtlpJson(this.project, "opaque-span-set", 0, payload).spans;
        // Conservative per-span claims also block overlapping, rearranged
        // batches. A crash/conflict before the batch claim can quarantine
        // unsent spans; it cannot send any spanning the conflict.
        const batchId = digest(JSON.stringify(["batch", identities]));
        const bound = bindOtlpJson(this.project, batchId, 0, payload);
        for (const identity of identities) {
          const key = digest(JSON.stringify(["span", this.project, identity]));
          const binding = digest(JSON.stringify(["span", key]));
          if (this.checkEligibility) await this.checkEligibility();
          await this.journal.reserve(key, binding);
          if (this.checkEligibility) await this.checkEligibility();
          if (!(await this.journal.claimSubmission(key, binding))) {
            this.observe({ kind: "held" });
            // Verify only an exact externally-attempted batch. This rejects
            // altered payloads and virgin/partly fenced overlapping batches.
            if (this.readback) {
              try {
                const status = await this.journal.read(bound.key, bound.binding);
                if (status === "submission-uncertain" || status === "accepted-incomplete") {
                  verified = await this.verifyStored(
                    batchId,
                    identities,
                    bound.startMillisById,
                    bound.nativeRoots,
                  );
                }
              } catch (error) {
                if (error instanceof RootHostEvidenceError) this.hostFailure = error;
                // No exact evidence; preserve the hold without another send.
              }
            }
            return;
          }
        }
        const outcome = await submitBoundOtlpJson(
          this.journal,
          this.project,
          batchId,
          0,
          payload,
          this.sender,
          this.checkEligibility,
        );
        this.observe(outcome);
        if (outcome.kind === "acknowledged" || outcome.kind === "unknown") {
          verified = await this.verifyStored(
            batchId,
            identities,
            bound.startMillisById,
            bound.nativeRoots,
          );
        }
      } catch (error) {
        if (error instanceof RootHostEvidenceError) this.hostFailure = error;
        this.observe({ kind: "unknown" });
      } finally {
        this.unverified ||= !verified;
        if (verified) this.verifiedBatches++;
        callback(
          verified || this.requireTurnCheckpoint
            ? { code: 0 }
            : { code: 1, error: new Error("OTLP storage is not independently verified") },
        );
      }
    };
    this.pending = this.pending.then(work, work);
  }

  private async verifyStored(
    batchId: string,
    identities: readonly string[],
    startMillisById: Readonly<Record<string, number>>,
    nativeRoots: readonly string[],
  ): Promise<boolean> {
    if (!this.readback) return false;
    // The injected function must be an independently authorized storage
    // reader, never an intake acknowledgement or a constructed local echo.
    // Bound our wait even if a defective adapter ignores cancellation.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const evidence = await Promise.race([
        this.readback(
          Object.freeze({
            project: this.project,
            batchId,
            identities,
            startMillisById,
            nativeRoots,
          }),
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("OTLP readback timed out")), 4_000);
        }),
      ]);
      if (
        evidence.source !== "independent-storage" ||
        evidence.project !== this.project ||
        evidence.batchId !== batchId ||
        evidence.identities.length !== identities.length
      )
        return false;
      const actual = new Set(evidence.identities);
      if (!identities.every((expected) => actual.has(expected))) return false;
      if (this.requireRootHost) {
        const confirmed = new Set(evidence.hostConfirmedRoots ?? []);
        if (confirmed.size !== nativeRoots.length || nativeRoots.some((id) => !confirmed.has(id))) {
          this.hostFailure = new RootHostEvidenceError("host-evidence-ambiguous");
          return false;
        }
        for (const id of confirmed) this.verifiedRoots.add(id);
      }
      return true;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async verifiedTurnCheckpoint(): Promise<void> {
    await this.pending;
    if (this.hostFailure) throw this.hostFailure;
    if (this.unverified || !this.verifiedBatches)
      throw new Error("OTLP turn storage is not independently verified");
    if (this.requireRootHost && this.verifiedRoots.size !== 1)
      throw new RootHostEvidenceError("host-evidence-ambiguous");
    this.verifiedBatches = 0;
    this.verifiedRoots.clear();
  }

  forceFlush(): Promise<void> {
    return this.pending;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    await this.pending;
  }
}
