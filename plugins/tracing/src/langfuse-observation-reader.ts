// Explicit opt-in only. Scope/CA/auth are supplied by the authorized caller.
import { createHash } from "node:crypto";
import { request } from "node:https";
import type { IndependentReadback } from "./journal-span-exporter.js";

export type MonitorTrust = Readonly<{
  /** Exact already-authorized monitor origin, not inferred from a trace. */
  origin: string;
  caPem: string;
  caSha256: string;
}>;

type Authority = Readonly<{
  baseUrl: string;
  publicKey: string;
  secretKey: string;
  project: string;
  expectedRootHost?: string;
  trust: MonitorTrust;
}>;

const BUDGET_MS = 3500;
const MAX_OBSERVATIONS = 64;
const MAX_PARALLEL = 4;
export class RootHostEvidenceError extends Error {
  constructor(
    readonly code: "host-predicate-unsupported" | "host-evidence-ambiguous" | "host-not-confirmed",
  ) {
    super(code);
  }
}
class ReadbackHttpError extends Error {
  constructor(readonly httpStatus: number) {
    super("Bounded Langfuse readback unavailable");
  }
}

function record(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid readback");
  return data as Record<string, unknown>;
}

function verifiedOrigin(authority: Authority): URL {
  const url = new URL(authority.baseUrl);
  if (
    url.protocol !== "https:" ||
    url.origin !== authority.trust.origin ||
    url.pathname !== "/" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !authority.publicKey ||
    !authority.secretKey ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(authority.project) ||
    !/^[a-f0-9]{64}$/.test(authority.trust.caSha256) ||
    createHash("sha256").update(authority.trust.caPem).digest("hex") !== authority.trust.caSha256
  )
    throw new Error("Unverified readback authority");
  return url;
}

/** Stateless, independently authenticated read-only HTTPS. No fallback, redirects,
 * retries, ingestion callbacks, local record capture, or access discovery. */
export function createLangfuseObservationReader(
  authority: Authority,
): IndependentReadback & { verifyAuthority: () => Promise<void> } {
  const url = verifiedOrigin(authority);
  const expectedHost = authority.expectedRootHost;
  if (expectedHost !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(expectedHost))
    throw new Error("invalid approved root host");
  const auth =
    "Basic " + Buffer.from(authority.publicKey + ":" + authority.secretKey).toString("base64");
  const get = (
    path: string,
    maximum: number,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const failed = () => reject(new Error("Bounded Langfuse readback unavailable"));
      const req = request(
        new URL(path, url),
        {
          method: "GET",
          headers: {
            Authorization: auth,
            Accept: "application/json",
            "Accept-Encoding": "identity",
          },
          ca: authority.trust.caPem,
          rejectUnauthorized: true,
          signal,
        },
        (res) => {
          if (
            res.statusCode !== 200 ||
            !res.headers["content-type"]?.startsWith("application/json") ||
            ![undefined, "identity"].includes(res.headers["content-encoding"])
          ) {
            res.destroy();
            reject(new ReadbackHttpError(res.statusCode ?? 0));
            return;
          }
          let size = 0;
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > maximum) {
              res.destroy();
              failed();
            } else {
              chunks.push(chunk);
            }
          });
          res.on("end", () => {
            try {
              const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
              resolve(record(JSON.parse(body)));
            } catch {
              failed();
            }
          });
          res.on("aborted", failed);
          res.on("error", failed);
        },
      );
      req.on("error", failed);
      req.end();
    });

  async function verifyProject(signal: AbortSignal): Promise<void> {
    const metadata = await get("/api/public/projects", 16 * 1024, signal);
    if (
      !Array.isArray(metadata.data) ||
      metadata.data.length !== 1 ||
      record(metadata.data[0]).id !== authority.project
    )
      throw new Error("Readback project authority does not match");
  }

  const read: IndependentReadback = async (binding) => {
    if (
      binding.project !== authority.project ||
      !/^[a-f0-9]{64}$/.test(binding.batchId) ||
      !binding.identities.length ||
      binding.identities.length > MAX_OBSERVATIONS ||
      new Set(binding.identities).size !== binding.identities.length
    ) {
      throw new Error("Invalid readback binding");
    }
    const nativeRoots = new Set(binding.nativeRoots ?? []);
    if (
      expectedHost &&
      (nativeRoots.size !== (binding.nativeRoots ?? []).length ||
        [...nativeRoots].some((id) => !binding.identities.includes(id)))
    )
      throw new RootHostEvidenceError("host-evidence-ambiguous");
    const confirmedRoots: string[] = [];
    // Validate the entire request before performing even the project GET.
    const jobs = binding.identities.map((identity) => {
      const id = /^([0-9a-f]{32}):([0-9a-f]{16})$/.exec(identity);
      const ms = binding.startMillisById[identity];
      if (
        !id ||
        !/[1-9a-f]/.test(id[1]) ||
        !/[1-9a-f]/.test(id[2]) ||
        !Number.isSafeInteger(ms) ||
        ms < 946684800000 ||
        ms >= 4102444800000
      ) {
        throw new Error("Missing exact readback observation time or ID");
      }
      const from = new Date(ms - 1000).toISOString();
      const to = new Date(ms + 1000).toISOString();
      const search = new URLSearchParams({
        traceId: id[1],
        fields: "core",
        limit: "2",
        fromStartTime: from,
        toStartTime: to,
        filter: JSON.stringify([{ type: "string", column: "id", operator: "=", value: id[2] }]),
      });
      return { identity, trace: id[1], span: id[2], from, to, search };
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BUDGET_MS);
    try {
      await verifyProject(controller.signal);
      const stored: string[] = [];
      let next = 0;
      await Promise.all(
        Array.from({ length: Math.min(jobs.length, MAX_PARALLEL) }, async () => {
          while (next < jobs.length && !controller.signal.aborted) {
            const item = jobs[next++];
            const filter = [{ type: "string", column: "id", operator: "=", value: item.span }];
            const root = expectedHost !== undefined && nativeRoots.has(item.identity);
            const lookup = async (host?: string) => {
              const search = new URLSearchParams(item.search);
              if (host !== undefined)
                search.set(
                  "filter",
                  JSON.stringify([
                    ...filter,
                    {
                      type: "stringObject",
                      column: "metadata",
                      key: "codex.host",
                      operator: "=",
                      value: host,
                    },
                  ]),
                );
              try {
                const response = await get(
                  "/api/public/v2/observations?" + search,
                  4096,
                  controller.signal,
                );
                const rows = response.data;
                const metadata = record(response.meta);
                if (
                  !Array.isArray(rows) ||
                  rows.length > 1 ||
                  (metadata.cursor !== undefined && metadata.cursor !== null)
                )
                  throw new Error("Unbounded readback response");
                if (!rows.length) return false;
                const row = record(rows[0]);
                if (
                  row.traceId !== item.trace ||
                  row.id !== item.span ||
                  (Object.hasOwn(row, "projectId") && row.projectId !== authority.project) ||
                  (root &&
                    (!Object.hasOwn(row, "parentObservationId") ||
                      ![null, ""].includes(row.parentObservationId as null | string))) ||
                  ["input", "output", "metadata", "prompt", "completion"].some((k) =>
                    Object.hasOwn(row, k),
                  ) ||
                  (Object.hasOwn(row, "startTime") &&
                    (typeof row.startTime !== "string" ||
                      !Number.isFinite(Date.parse(row.startTime)) ||
                      Date.parse(row.startTime) < Date.parse(item.from) ||
                      Date.parse(row.startTime) >= Date.parse(item.to)))
                ) {
                  throw new Error("Readback observation scope does not match");
                }
                return true;
              } catch (error) {
                if (
                  root &&
                  host !== undefined &&
                  error instanceof ReadbackHttpError &&
                  [400, 422].includes(error.httpStatus)
                )
                  throw new RootHostEvidenceError("host-predicate-unsupported");
                if (root) throw new RootHostEvidenceError("host-evidence-ambiguous");
                throw error;
              }
            };
            if (!(await lookup())) continue; // not yet observed; not a delivery receipt
            if (root) {
              // A reserved deterministic control string is intentionally not
              // a hostname; a hit indicates ignored or invalid server filtering.
              const impossible = "_codex_no_host_" + binding.batchId;
              if (await lookup(impossible))
                throw new RootHostEvidenceError("host-predicate-unsupported");
              if (!(await lookup(expectedHost)))
                throw new RootHostEvidenceError("host-not-confirmed");
              confirmedRoots.push(item.identity);
            }
            stored.push(item.identity);
          }
        }),
      );
      if (controller.signal.aborted) throw new Error("Readback deadline exceeded");
      return {
        source: "independent-storage",
        project: binding.project,
        batchId: binding.batchId,
        identities: Object.freeze(stored.sort()),
        ...(expectedHost ? { hostConfirmedRoots: Object.freeze(confirmedRoots.sort()) } : {}),
      };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };
  return Object.assign(read, {
    verifyAuthority: () => verifyProject(AbortSignal.timeout(BUDGET_MS)),
  });
}
