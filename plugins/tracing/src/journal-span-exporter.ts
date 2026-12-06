// Source-only SpanExporter adapter. Existing Stop/Worker configuration does not import it.
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { gzipSync } from "node:zlib";
import type { AttemptJournal } from "./attempt-journal.js";
import { bindOtlpJson, submitBoundOtlpJson } from "./otlp-json-attempt.js";

type Serializer<T> = { serializeRequest(spans: T[]): Uint8Array | undefined };
type Outcome = Awaited<ReturnType<typeof submitBoundOtlpJson>>;
type ExportResult = { code: 0 | 1; error?: Error };
type ReceiverConfig = {
  baseUrl: string;
  publicKey: string;
  secretKey: string;
};
const REQUEST_LIMIT = 16 * 1024 * 1024;
const RESPONSE_LIMIT = 64 * 1024;
const TIMEOUT_MS = 15_000;

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeSender(config: ReceiverConfig) {
  const url = new URL(config.baseUrl.replace(/\/$/, "") + "/api/public/otel/v1/traces");
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !url.pathname.endsWith("/api/public/otel/v1/traces") || !config.publicKey || !config.secretKey) {
    throw new Error("invalid OTLP receiver binding");
  }
  const auth = Buffer.from(config.publicKey + ":" + config.secretKey).toString("base64");
  return (payload: string): Promise<{ status: number; contentType: string | undefined; body: string }> => {
    const compressed = gzipSync(payload);
    return new Promise((resolve, reject) => {
      const transport = url.protocol === "https:" ? httpsRequest : httpRequest;
      const req = transport(url, {method: "POST", headers: {
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
        "Content-Length": compressed.length,
        Authorization: "Basic " + auth,
        "x-langfuse-ingestion-version": "4",
        "User-Agent": "OTel-OTLP-Exporter-JavaScript/0.222.0",
      }}, (res) => {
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
            const body = new TextDecoder("utf-8", {fatal:true}).decode(Buffer.concat(chunks));
            resolve({status:res.statusCode ?? 0, contentType:res.headers["content-type"], body});
          } catch {
            reject(new Error("invalid OTLP response encoding"));
          }
        });
        res.on("error", () => {
          clearTimeout(timer);
          reject(new Error("OTLP response unavailable"));
        });
      });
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
 * intentionally remains non-success to the ordinary SDK callback until a
 * future independently verified storage checkpoint exists.
 */
export class JournalSpanExporter<T> {
  private pending: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly sender: ReturnType<typeof makeSender>;

  constructor(
    private readonly serializer: Serializer<T>,
    private readonly journal: AttemptJournal,
    private readonly project: string,
    receiver: ReceiverConfig,
    private readonly observe: (outcome: Outcome) => void,
  ) {
    if (!project) throw new Error("missing OTLP project binding");
    this.sender = makeSender(receiver);
  }

  export(spans: T[], callback: (result: ExportResult) => void): void {
    if (this.closed) {
      callback({code:1, error:new Error("OTLP exporter is closed")});
      return;
    }
    const work = async (): Promise<void> => {
      try {
        const serialized = this.serializer.serializeRequest(spans);
        if (!serialized?.byteLength || serialized.byteLength > REQUEST_LIMIT) {
          throw new Error("invalid serialized OTLP batch");
        }
        const payload = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true}).decode(serialized);
        const identities = bindOtlpJson(this.project, "opaque-span-set", 0, payload).spans;
        // Conservative per-span claims also block overlapping, rearranged
        // batches. A crash/conflict before the batch claim can quarantine
        // unsent spans; it cannot send any spanning the conflict.
        for (const identity of identities) {
          const key = digest(JSON.stringify(["span", this.project, identity]));
          const binding = digest(JSON.stringify(["span", key]));
          await this.journal.reserve(key, binding);
          if (!await this.journal.claimSubmission(key, binding)) {
            this.observe({ kind: "held" });
            return;
          }
        }
        const batchId = digest(JSON.stringify(["batch", identities]));
        this.observe(await submitBoundOtlpJson(this.journal, this.project, batchId, 0, payload, this.sender));
      } catch {
        this.observe({kind:"unknown"});
      } finally {
        callback({code:1, error:new Error("OTLP storage is not independently verified")});
      }
    };
    this.pending = this.pending.then(work, work);
  }

  forceFlush(): Promise<void> {
    return this.pending;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    await this.pending;
  }
}
