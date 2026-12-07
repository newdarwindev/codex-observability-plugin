import { getConfig } from "./config.js";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { setDefaultResultOrder } from "node:dns";
import { setupInstrumentation, type VerifiedExportOptions } from "./instrumentation.js";
import { RootHostEvidenceError } from "./langfuse-observation-reader.js";
import { readExternalParentSpanContext } from "./parent-context.js";
import { bindSessionEligibility, SessionEligibilityError } from "./session-eligibility.js";
import { markTurnUploaded } from "./sidecar.js";
import { convertRollout } from "./trace.js";
import type { HookInput } from "./types.js";
import { debugLog, readStdin, setDebug } from "./utils.js";

let failOnError = process.env.LANGFUSE_CODEX_FAIL_ON_ERROR === "true";

/**
 * Entry point for the Codex `Stop` hook.
 *
 * Codex pipes a JSON payload to stdin after every turn. We resolve config,
 * bail out unless tracing is explicitly enabled, then convert the rollout
 * transcript into Langfuse traces.
 *
 * The hook fails open: any error is logged (in debug mode) and swallowed so a
 * tracing problem never blocks the Codex session. Set
 * `LANGFUSE_CODEX_FAIL_ON_ERROR=true` while testing if you want Codex to report
 * hook failures instead.
 */
export async function runHook(approved?: VerifiedExportOptions): Promise<void> {
  // Link-local IPv6 answers can precede a reachable IPv4 address on .local
  // hosts. Node's fetch then fails before the exporter reaches Langfuse.
  setDefaultResultOrder("ipv4first");
  if (process.env.LANGFUSE_CODEX_WORKER_JOB) {
    await runWorker(process.env.LANGFUSE_CODEX_WORKER_JOB, approved);
    return;
  }
  if (process.env.LANGFUSE_CODEX_SCAN_QUEUE === "true") {
    if (approved) throw new Error("verified export cannot spawn unbound workers");
    const directory = path.join(os.homedir(), ".codex", "langfuse-queue");
    const files = await fs.readdir(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    for (const file of files.filter((name) => name.endsWith(".json"))) {
      startWorker(path.join(directory, file));
    }
    return;
  }
  let hookInput: HookInput;
  try {
    hookInput = await readStdin<HookInput>();
  } catch (error) {
    return;
  }

  if (!approved && process.env.LANGFUSE_CODEX_ASYNC !== "false" && hookInput.transcript_path) {
    const config = await getConfig();
    if (config.enabled && config.public_key && config.secret_key) {
      await queueHook(hookInput);
      return;
    }
  }

  await exportHook(hookInput, false, approved);
}

async function queueHook(input: HookInput): Promise<void> {
  const directory = path.join(os.homedir(), ".codex", "langfuse-queue");
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const name = createHash("sha256").update(input.transcript_path!).digest("hex");
  const job = path.join(directory, `${name}.json`);
  const temporary = path.join(directory, `${name}.${process.pid}.tmp`);
  const file = await fs.open(temporary, "w", 0o600);
  try {
    await file.writeFile(JSON.stringify(input));
    await file.sync();
  } finally {
    await file.close();
  }
  await fs.rename(temporary, job);
  const directoryHandle = await fs.open(directory, "r");
  try {
    await directoryHandle.sync();
  } finally {
    await directoryHandle.close();
  }
  startWorker(job);
}

function startWorker(job: string): void {
  const child = spawn(process.execPath, [process.argv[1]], {
    cwd: process.cwd(),
    detached: true,
    stdio: "ignore",
    env: { ...process.env, LANGFUSE_CODEX_WORKER_JOB: job },
  });
  child.unref();
}

async function runWorker(job: string, approved?: VerifiedExportOptions): Promise<void> {
  const lock = `${job}.lock`;
  let prechecked: string | undefined;
  if (approved?.eligibility) {
    prechecked = await fs.readFile(job, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (prechecked === undefined) return;
    const gate = await bindSessionEligibility(
      approved.eligibility,
      JSON.parse(prechecked) as HookInput,
    );
    await gate.check();
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fs.mkdir(lock);
      await fs.writeFile(path.join(lock, "pid"), String(process.pid));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = Number(await fs.readFile(path.join(lock, "pid"), "utf8").catch(() => "0"));
      if (!owner) {
        const age = Date.now() - (await fs.stat(lock)).mtimeMs;
        if (age < 60_000) return;
      }
      if (owner) {
        try {
          process.kill(owner, 0);
          return;
        } catch (signalError) {
          if ((signalError as NodeJS.ErrnoException).code !== "ESRCH") return;
        }
      }
      await fs.rm(lock, { recursive: true, force: true });
      if (attempt === 1) return;
    }
  }
  try {
    let delay = 1_000;
    while (true) {
      let contents: string;
      try {
        contents = await fs.readFile(job, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw error;
      }
      try {
        if (prechecked !== undefined && contents !== prechecked) {
          throw new SessionEligibilityError("identity-mismatch");
        }
        await exportHook(JSON.parse(contents) as HookInput, true, approved);
        if ((await fs.readFile(job, "utf8")) === contents) {
          await fs.unlink(job);
          await fs.rm(`${job}.status`, { force: true });
          return;
        }
        delay = 1_000;
      } catch (error) {
        if (approved) {
          // Hold the existing exact job for explicit independently bound
          // readback. Do not initiate another ingest attempt in this process.
          await fs.writeFile(
            `${job}.status`,
            JSON.stringify({
              state:
                error instanceof SessionEligibilityError ? "eligibility-held" : "verification-held",
              ...(error instanceof RootHostEvidenceError || error instanceof SessionEligibilityError
                ? { reason: error.code }
                : {}),
            }),
            {
              mode: 0o600,
            },
          );
          return;
        }
        const previous = await fs
          .readFile(`${job}.status`, "utf8")
          .then((value) => JSON.parse(value) as { attempts?: number })
          .catch(() => ({ attempts: 0 }));
        const retryInMs = Math.floor(delay * (0.75 + Math.random() * 0.5));
        await fs.writeFile(
          `${job}.status`,
          JSON.stringify({
            failedAt: new Date().toISOString(),
            message: error instanceof Error ? error.message : String(error),
            attempts: (previous.attempts ?? 0) + 1,
            retryInMs,
          }),
          { mode: 0o600 },
        );
        await new Promise((resolve) => setTimeout(resolve, retryInMs));
        delay = Math.min(delay * 2, 60_000);
      }
    }
  } finally {
    await fs.rm(lock, { recursive: true, force: true });
  }
}

async function exportHook(
  hookInput: HookInput,
  reportFailure = false,
  approved?: VerifiedExportOptions,
): Promise<void> {
  const gate = approved?.eligibility
    ? await bindSessionEligibility(approved.eligibility, hookInput)
    : undefined;
  const config = await getConfig();
  setDebug(config.debug);
  failOnError = config.fail_on_error;

  if (!config.enabled) {
    if (reportFailure) throw new Error("Tracing is disabled");
    debugLog("tracing disabled (set TRACE_TO_LANGFUSE=true to enable)");
    return;
  }
  if (!config.public_key || !config.secret_key) {
    if (reportFailure) throw new Error("Langfuse credentials are missing");
    debugLog("missing LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY; skipping");
    return;
  }
  if (!hookInput.transcript_path) {
    debugLog("hook payload missing transcript_path; skipping");
    return;
  }

  const parentSpanContext = readExternalParentSpanContext(process.env, config.fail_on_error);
  if (gate && parentSpanContext) throw new SessionEligibilityError("lineage-unresolved");
  if (parentSpanContext && config.trace_seed) {
    debugLog("trace_seed ignored: an external parent trace context takes precedence");
  }

  const transcriptPath = hookInput.transcript_path;
  const instrumentation = setupInstrumentation(config, transcriptPath, approved, gate);
  let failure: unknown;

  try {
    await convertRollout(transcriptPath, {
      config,
      parentSpanContext,
      stoppedTurnId: hookInput.turn_id ?? undefined,
      eligibility: gate,
      onProgress: instrumentation.flush,
      // Flush and record each turn before converting the next: a backlog is
      // delivered incrementally instead of all-or-nothing, and only one turn's
      // spans are held in memory at a time. Record delivery only after the
      // flush: a turn marked despite a failed export is lost silently, while
      // an unmarked one is retried.
      onTurnExported: async (turnId) => {
        await instrumentation.flush();
        if (gate) await gate.check();
        await instrumentation.verifiedTurnCheckpoint?.();
        if (gate) await gate.check();
        await markTurnUploaded(transcriptPath, turnId);
      },
    });
  } catch (error) {
    failure = error;
    debugLog("failed to convert rollout:", error);
  }

  try {
    await instrumentation.shutdown();
  } catch (error) {
    failure ??= error;
    debugLog("error during flush/shutdown:", error);
  }

  if (gate?.holdReason()) throw gate.holdReason();
  if (failure) {
    if (failure instanceof SessionEligibilityError || config.fail_on_error || reportFailure)
      throw failure;
    debugLog("export incomplete; leaving the remaining turns unmarked so they stay retryable");
  }
}

runHook().catch((error) => {
  if (process.env.LANGFUSE_CODEX_DEBUG === "true") {
    console.error("[langfuse-codex] fatal:", error);
  }
  if (failOnError || process.env.LANGFUSE_CODEX_WORKER_JOB) {
    process.exitCode = 1;
  }
});
