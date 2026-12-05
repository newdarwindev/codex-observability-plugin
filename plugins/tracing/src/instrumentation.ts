import { createHash, randomBytes } from "node:crypto";

import { LangfuseSpanProcessor } from "@langfuse/otel";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { setLangfuseTracerProvider } from "@langfuse/tracing";
import {
  defaultResource,
  detectResources,
  envDetector,
  resourceFromAttributes,
} from "@opentelemetry/resources";
import { NodeTracerProvider } from "@opentelemetry/sdk-trace-node";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-base";

import type { Config } from "./config.js";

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
export function setupInstrumentation(config: Config): Instrumentation {
  const auth = Buffer.from(`${config.public_key}:${config.secret_key}`).toString("base64");
  const exporter = new SerialExporter(
    new OTLPTraceExporter({
      url: `${config.base_url.replace(/\/$/, "")}/api/public/otel/v1/traces`,
      headers: { Authorization: `Basic ${auth}`, "x-langfuse-ingestion-version": "4" },
      timeoutMillis: 15_000,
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
    flush: () => spanProcessor.forceFlush(),
    shutdown: async () => {
      await spanProcessor.forceFlush();
      await provider.shutdown();
      setLangfuseTracerProvider(null);
    },
  };
}
