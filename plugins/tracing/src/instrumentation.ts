import { createHash, randomBytes } from "node:crypto";

import { LangfuseSpanProcessor } from "@langfuse/otel";
import { uploadMedia } from "@langfuse/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { setLangfuseTracerProvider } from "@langfuse/tracing";
import { CompressionAlgorithm } from "@opentelemetry/otlp-exporter-base";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import {
  defaultResource,
  detectResources,
  envDetector,
  resourceFromAttributes,
} from "@opentelemetry/resources";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";

import type { SessionEligibility, SessionGate } from "./session-eligibility.js";
import type { Config } from "./config.js";
import { MediaReceiptLedger, type MediaReceipt } from "./media-receipts.js";
import { AttemptJournal } from "./attempt-journal.js";
import {
  JournalSpanExporter,
  type IndependentReadback,
  type SeparateTraceRoute,
} from "./journal-span-exporter.js";
import {
  createLangfuseObservationReader,
  type MonitorTrust,
} from "./langfuse-observation-reader.js";

export type VerifiedExportOptions = Readonly<{
  project: string;
  journalDirectory: string;
  traceRoute?: SeparateTraceRoute;
  expectedRootHost?: string;
  eligibility?: SessionEligibility;
}> &
  (
    | { readback: IndependentReadback; monitorTrust?: never }
    | { monitorTrust: MonitorTrust; readback?: never }
  );

const TRACE_ID_HEX_CHARS = 32;
const SPAN_ID_HEX_CHARS = 16;

let idSeed: string | undefined;
let idCounter = 0;

export function seedIds(seed: string | undefined): void {
  idSeed = seed;
  idCounter = 0;
}

export function currentIdSeed(): string | undefined {
  return idSeed;
}

function seededId(kind: "trace" | "span"): string {
  const hexChars = kind === "trace" ? TRACE_ID_HEX_CHARS : SPAN_ID_HEX_CHARS;
  if (idSeed === undefined) return randomBytes(hexChars / 2).toString("hex");
  return createHash("sha256")
    .update(`${idSeed}:${kind}:${idCounter++}`)
    .digest("hex")
    .slice(0, hexChars);
}

export type Instrumentation = {
  /** Export every buffered span; rejects if the export fails. */
  flush: () => Promise<void>;
  verifiedTurnCheckpoint?: () => Promise<void>;
  /** Flush buffered spans and tear down the tracer provider. */
  shutdown: () => Promise<void>;
};

const DEFAULT_SERVICE_NAME = "codex";

class SerialExporter implements SpanExporter {
  private pending: Promise<void> = Promise.resolve();

  constructor(private readonly delegate: SpanExporter) {}

  export(spans: ReadableSpan[], callback: (result: ExportResult) => void): void {
    const send = () =>
      new Promise<void>((resolve) => {
        try {
          this.delegate.export(spans, (result) => {
            try {
              callback(result);
            } finally {
              resolve();
            }
          });
        } catch (error) {
          callback({ code: ExportResultCode.FAILED, error: error as Error });
          resolve();
        }
      });
    this.pending = this.pending.then(send, send);
  }

  async forceFlush(): Promise<void> {
    await this.pending;
    await this.delegate.forceFlush?.();
  }

  async shutdown(): Promise<void> {
    await this.pending;
    await this.delegate.shutdown();
  }
}

function trackMediaFailures(
  spanProcessor: LangfuseSpanProcessor,
  ledger?: MediaReceiptLedger,
  gate?: SessionGate,
): () => void {
  type Upload = Parameters<typeof uploadMedia>[0];
  type MediaService = {
    apiClient: Upload["apiClient"];
    logger: Upload["logger"];
    handleUpload: (
      args: Pick<Upload, "media" | "traceId" | "observationId" | "field">,
    ) => Promise<void>;
  };
  const service = (spanProcessor as unknown as { mediaService: MediaService }).mediaService;
  const failures: unknown[] = [];
  service.handleUpload = async (args) => {
    let mediaId = `unknown:${args.traceId}:${args.observationId ?? ""}:${args.field}`;
    let sha256: string | null = null;
    const receipt = (state: MediaReceipt["state"], error?: unknown): MediaReceipt => ({
      mediaId,
      sha256,
      traceId: args.traceId,
      observationId: args.observationId,
      field: args.field,
      state,
      updatedAt: new Date().toISOString(),
      ...(error === undefined
        ? {}
        : { error: error instanceof Error ? error.message : String(error) }),
    });
    try {
      if (gate) await gate.check();
      mediaId = (await args.media.getId()) ?? mediaId;
      sha256 = (await args.media.getSha256Hash()) ?? null;
      if (gate) await gate.check();
      await uploadMedia({ ...args, apiClient: service.apiClient, logger: service.logger });
      await ledger?.record(receipt("uploaded"));
    } catch (error) {
      failures.push(error);
      if (!gate?.holdReason()) await ledger?.record(receipt("failed", error));
      throw error;
    }
  };
  return () => {
    const failed = failures.splice(0);
    if (failed.length)
      throw new Error(`${failed.length} media upload(s) failed`, { cause: failed[0] });
  };
}

function buildResource() {
  return defaultResource()
    .merge(resourceFromAttributes({ "service.name": DEFAULT_SERVICE_NAME }))
    .merge(detectResources({ detectors: [envDetector] }));
}

/**
 * Configure an isolated OpenTelemetry tracer provider wired to Langfuse.
 *
 * We register a dedicated `NodeTracerProvider` (rather than the full auto-
 * instrumenting `NodeSDK`) so the bundle stays small and free of dynamic
 * instrumentation loading. Registering the provider also installs the
 * AsyncLocalStorage context manager that `propagateAttributes` relies on.
 *
 * We use `exportMode: "batched"` and the hook calls `flush()` once per turn:
 * batching a turn's spans into one (or a few) requests is far faster than one
 * request per span — important for the hook's timeout budget — while flushing
 * between turns keeps a backlog of pending turns from piling up in memory.
 * `shutdown()` below calls `forceFlush()` before the process exits.
 */
export function setupInstrumentation(
  config: Config,
  rolloutFile?: string,
  approved?: VerifiedExportOptions,
  gate?: SessionGate,
): Instrumentation {
  // No configuration/env flag enables this. Only an explicitly constructed
  // in-process harness/bootstrap may supply an authorized independent reader.
  const monitorReader = approved?.monitorTrust
    ? createLangfuseObservationReader({
        baseUrl: config.base_url,
        publicKey: config.public_key!,
        secretKey: config.secret_key!,
        project: approved.project,
        expectedRootHost: approved.expectedRootHost,
        trust: approved.monitorTrust,
      })
    : undefined;
  if ((approved?.traceRoute || approved?.expectedRootHost !== undefined) && !monitorReader) {
    throw new Error("separate trace route requires the approved monitor authority");
  }
  const approvedReader = monitorReader ?? approved?.readback;
  const verifiedExporter = approved
    ? new JournalSpanExporter<ReadableSpan>(
        JsonTraceSerializer,
        new AttemptJournal(approved.journalDirectory),
        approved.project,
        {
          baseUrl: config.base_url,
          publicKey: config.public_key!,
          secretKey: config.secret_key!,
          traceRoute: approved.traceRoute,
          verifyTraceAuthority: approved.traceRoute ? monitorReader?.verifyAuthority : undefined,
        },
        () => {},
        approvedReader,
        true, // export progress is not the required per-turn storage checkpoint
        approved.expectedRootHost !== undefined,
        gate?.check,
      )
    : undefined;
  const auth = Buffer.from(`${config.public_key}:${config.secret_key}`).toString("base64");
  const exporter = new SerialExporter(
    verifiedExporter ??
      new OTLPTraceExporter({
        url: `${config.base_url.replace(/\/$/, "")}/api/public/otel/v1/traces`,
        headers: { Authorization: `Basic ${auth}`, "x-langfuse-ingestion-version": "4" },
        timeoutMillis: 15_000,
        compression: CompressionAlgorithm.GZIP,
      }),
  );
  const spanProcessor = new LangfuseSpanProcessor({
    publicKey: config.public_key,
    secretKey: config.secret_key,
    baseUrl: config.base_url,
    environment: config.environment,
    exportMode: "batched",
    exporter,
    flushAt: 64,
    shouldExportSpan: () => true,
  });
  const checkMedia = trackMediaFailures(
    spanProcessor,
    rolloutFile ? new MediaReceiptLedger(rolloutFile) : undefined,
    gate,
  );

  const provider = new NodeTracerProvider({
    resource: buildResource(),
    spanProcessors: [spanProcessor],
    idGenerator: {
      generateTraceId: () => seededId("trace"),
      generateSpanId: () => seededId("span"),
    },
  });
  provider.register();

  // Bind explicitly: the global registry can refuse the registration silently.
  setLangfuseTracerProvider(provider);

  return {
    ...(verifiedExporter
      ? { verifiedTurnCheckpoint: () => verifiedExporter.verifiedTurnCheckpoint() }
      : {}),
    flush: async () => {
      await spanProcessor.forceFlush();
      checkMedia();
    },
    shutdown: async () => {
      await spanProcessor.forceFlush();
      checkMedia();
      await provider.shutdown();
      setLangfuseTracerProvider(null);
    },
  };
}
