import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const hookConfigFile = path.join(repoRoot, "plugins/tracing/hooks/hooks.json");
const pluginRootDir = path.join(repoRoot, "plugins/tracing");

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function readHookCommand(): string {
  const config = JSON.parse(fs.readFileSync(hookConfigFile, "utf-8")) as {
    hooks: { Stop: Array<{ hooks: Array<{ command: string }> }> };
  };
  return config.hooks.Stop[0].hooks[0].command;
}

function decodedBody(req: http.IncomingMessage, chunks: Buffer[]): Buffer {
  const body = Buffer.concat(chunks);
  return req.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body;
}

function runShellCommand(
  command: string,
  options: { cwd: string; env: NodeJS.ProcessEnv; input: string },
): Promise<{ code: number | null; stderr: string; stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, {
      cwd: options.cwd,
      env: { LANGFUSE_CODEX_ASYNC: "false", ...options.env },
      shell: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("hook command timed out"));
    }, 10_000);

    child.stdout.setEncoding("utf-8");
    child.stderr.setEncoding("utf-8");
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timeout);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(options.input);
  });
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("bundled Stop hook command", () => {
  it("leaves a turn retryable when its attachment upload fails", async () => {
    const codexHome = makeTempDir("lf-codex-media-");
    const sessionsDir = path.join(codexHome, "sessions", "2026", "06", "03");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const rollout = path.join(sessionsDir, "rollout.jsonl");
    const image =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII=";
    const line = (type: string, payload: Record<string, unknown>) =>
      JSON.stringify({ timestamp: "2026-06-03T12:00:00.000Z", type, payload });
    fs.writeFileSync(
      rollout,
      [
        line("session_meta", { id: "sess-media-failure" }),
        line("event_msg", { type: "task_started", turn_id: "turn-media-failure" }),
        line("response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_image", image_url: image }],
        }),
        line("event_msg", { type: "task_complete", turn_id: "turn-media-failure" }),
      ].join("\n") + "\n",
    );
    let mediaRequests = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.url?.startsWith("/api/public/media")) mediaRequests++;
        res.writeHead(req.url?.startsWith("/api/public/media") ? 400 : 200, {
          "content-type": "application/json",
        });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      const result = await runShellCommand(readHookCommand(), {
        cwd: codexHome,
        env: {
          ...process.env,
          PLUGIN_ROOT: pluginRootDir,
          HOME: codexHome,
          CODEX_HOME: codexHome,
          TRACE_TO_LANGFUSE: "true",
          LANGFUSE_CODEX_FAIL_ON_ERROR: "true",
          LANGFUSE_PUBLIC_KEY: "pk-lf-test",
          LANGFUSE_SECRET_KEY: "sk-lf-test",
          LANGFUSE_BASE_URL: `http://127.0.0.1:${port}`,
        },
        input: JSON.stringify({ transcript_path: rollout, turn_id: "turn-media-failure" }),
      });
      expect(result.code).toBe(1);
      expect(mediaRequests).toBeGreaterThan(0);
      expect(fs.existsSync(`${rollout}.langfuse`)).toBe(false);
      const receipts = fs.readdirSync(`${rollout}.langfuse-media`);
      expect(receipts).toHaveLength(1);
      expect(
        JSON.parse(fs.readFileSync(path.join(`${rollout}.langfuse-media`, receipts[0]), "utf8"))
          .state,
      ).toBe("failed");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("retries a queued turn after the hook exits", async () => {
    const codexHome = makeTempDir("lf-codex-home-");
    const sessionsDir = path.join(codexHome, "sessions", "2026", "06", "03");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const rollout = path.join(sessionsDir, "rollout.jsonl");
    const timestamp = "2026-06-03T12:00:00.000Z";
    fs.writeFileSync(
      rollout,
      [
        JSON.stringify({ timestamp, type: "session_meta", payload: { id: "sess-async" } }),
        JSON.stringify({
          timestamp,
          type: "event_msg",
          payload: { type: "task_started", turn_id: "turn-async" },
        }),
        JSON.stringify({
          timestamp,
          type: "event_msg",
          payload: { type: "user_message", message: "Test" },
        }),
        JSON.stringify({
          timestamp,
          type: "event_msg",
          payload: { type: "agent_message", message: "Done" },
        }),
      ].join("\n") + "\n",
    );
    const jobName = createHash("sha256").update(rollout).digest("hex");
    const staleLock = path.join(codexHome, ".codex", "langfuse-queue", `${jobName}.json.lock`);
    fs.mkdirSync(staleLock, { recursive: true });
    fs.writeFileSync(path.join(staleLock, "pid"), "999999");
    let attempts = 0;
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        attempts++;
        res.writeHead(attempts === 1 ? 400 : 200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      const result = await runShellCommand(readHookCommand(), {
        cwd: codexHome,
        env: {
          ...process.env,
          PLUGIN_ROOT: pluginRootDir,
          HOME: codexHome,
          CODEX_HOME: codexHome,
          TRACE_TO_LANGFUSE: "true",
          LANGFUSE_CODEX_ASYNC: "true",
          LANGFUSE_PUBLIC_KEY: "pk-lf-test",
          LANGFUSE_SECRET_KEY: "sk-lf-test",
          LANGFUSE_BASE_URL: `http://127.0.0.1:${port}`,
        },
        input: JSON.stringify({ transcript_path: rollout, turn_id: "turn-async" }),
      });
      expect(result.code).toBe(0);
      const deadline = Date.now() + 10_000;
      while (!fs.existsSync(`${rollout}.langfuse`) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(fs.readFileSync(`${rollout}.langfuse`, "utf8")).toContain("turn-async");
      expect(attempts).toBeGreaterThanOrEqual(2);
      while (fs.existsSync(staleLock) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(fs.existsSync(staleLock)).toBe(false);
      fs.rmSync(`${rollout}.langfuse`);
      const queuedJob = path.join(codexHome, ".codex", "langfuse-queue", `${jobName}.json`);
      fs.writeFileSync(
        queuedJob,
        JSON.stringify({ transcript_path: rollout, turn_id: "turn-async" }),
      );
      const scan = await runShellCommand(readHookCommand(), {
        cwd: codexHome,
        env: {
          ...process.env,
          PLUGIN_ROOT: pluginRootDir,
          HOME: codexHome,
          CODEX_HOME: codexHome,
          LANGFUSE_CODEX_SCAN_QUEUE: "true",
          TRACE_TO_LANGFUSE: "true",
          LANGFUSE_PUBLIC_KEY: "pk-lf-test",
          LANGFUSE_SECRET_KEY: "sk-lf-test",
          LANGFUSE_BASE_URL: `http://127.0.0.1:${port}`,
        },
        input: "",
      });
      expect(scan.code).toBe(0);
      const scanDeadline = Date.now() + 10_000;
      while (fs.existsSync(queuedJob) && Date.now() < scanDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(fs.existsSync(queuedJob)).toBe(false);
      expect(attempts).toBeGreaterThanOrEqual(3);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);

  it("runs from an arbitrary session cwd via PLUGIN_ROOT instead of a relative repo path", async () => {
    const codexHome = makeTempDir("lf-codex-home-");
    const sessionCwd = makeTempDir("lf-codex-cwd-");

    const { code, stderr, stdout } = await runShellCommand(readHookCommand(), {
      cwd: sessionCwd,
      env: {
        ...process.env,
        PLUGIN_ROOT: pluginRootDir,
        CODEX_HOME: codexHome,
        HOME: codexHome,
      },
      input: JSON.stringify({
        hook_event_name: "Stop",
        transcript_path: path.join(sessionCwd, "rollout.jsonl"),
      }),
    });

    expect(code).toBe(0);
    expect(stdout).toBe("");
    expect(stderr).toBe("");
  });

  it("does not depend on the old marketplace-root relative path", () => {
    expect(readHookCommand()).not.toContain("./plugins/tracing/dist/index.mjs");
  });

  it("delivers and marks the final turn of a single-turn session", async () => {
    const codexHome = makeTempDir("lf-codex-home-");
    const sessionCwd = makeTempDir("lf-codex-cwd-");
    // Mirror the real `sessions/YYYY/MM/DD` layout: the hook derives the
    // sessions root from the rollout path to discover subagent threads.
    const sessionsDir = path.join(sessionCwd, "sessions", "2026", "06", "03");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const rollout = path.join(sessionsDir, "rollout.jsonl");

    // A one-turn session as the Stop hook sees it: the turn is still open on
    // disk, and no later Stop hook will ever fire to finalize it.
    const event = (payload: Record<string, unknown>) =>
      JSON.stringify({ timestamp: "2026-06-03T12:00:00.000Z", type: "event_msg", payload });
    fs.writeFileSync(
      rollout,
      [
        JSON.stringify({
          timestamp: "2026-06-03T12:00:00.000Z",
          type: "session_meta",
          payload: { id: "sess-final", cli_version: "0.149.0" },
        }),
        event({ type: "task_started", turn_id: "turn-final" }),
        event({ type: "user_message", message: "What is 1 + 1?" }),
        event({ type: "agent_message", message: "1 + 1 = 2." }),
      ].join("\n") + "\n",
    );

    const received: string[] = [];
    const encodings: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => {
        encodings.push(req.headers["content-encoding"]);
        received.push(decodedBody(req, chunks).toString("utf-8"));
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };

    try {
      const { code } = await runShellCommand(readHookCommand(), {
        cwd: sessionCwd,
        env: {
          ...process.env,
          PLUGIN_ROOT: pluginRootDir,
          CODEX_HOME: codexHome,
          HOME: codexHome,
          TRACE_TO_LANGFUSE: "true",
          LANGFUSE_PUBLIC_KEY: "pk-lf-test",
          LANGFUSE_SECRET_KEY: "sk-lf-test",
          LANGFUSE_BASE_URL: `http://127.0.0.1:${port}`,
        },
        input: JSON.stringify({
          hook_event_name: "Stop",
          session_id: "sess-final",
          turn_id: "turn-final",
          transcript_path: rollout,
        }),
      });

      expect(code).toBe(0);
      expect(received.join("")).toContain("turn-final");
      expect(encodings).toContain("gzip");
      expect(fs.readFileSync(`${rollout}.langfuse`, "utf-8").trim()).toBe("turn-final");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("marks each delivered turn even when a later turn's upload fails", async () => {
    const codexHome = makeTempDir("lf-codex-home-");
    const sessionCwd = makeTempDir("lf-codex-cwd-");
    const sessionsDir = path.join(sessionCwd, "sessions", "2026", "06", "03");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const rollout = path.join(sessionsDir, "rollout.jsonl");

    const event = (payload: Record<string, unknown>) =>
      JSON.stringify({ timestamp: "2026-06-03T12:00:00.000Z", type: "event_msg", payload });
    fs.writeFileSync(
      rollout,
      [
        JSON.stringify({
          timestamp: "2026-06-03T12:00:00.000Z",
          type: "session_meta",
          payload: { id: "sess-backlog", cli_version: "0.160.1" },
        }),
        event({ type: "task_started", turn_id: "turn-1" }),
        event({ type: "user_message", message: "First" }),
        event({ type: "agent_message", message: "One" }),
        event({ type: "task_complete", turn_id: "turn-1" }),
        event({ type: "task_started", turn_id: "turn-2" }),
        event({ type: "user_message", message: "Second" }),
        event({ type: "agent_message", message: "Two" }),
        event({ type: "task_complete", turn_id: "turn-2" }),
      ].join("\n") + "\n",
    );

    const received: string[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => {
        received.push(decodedBody(req, chunks).toString("utf-8"));
        // Accept the first turn's upload, then reject with a non-retryable status.
        res.writeHead(received.length === 1 ? 200 : 400, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };

    try {
      const { code } = await runShellCommand(readHookCommand(), {
        cwd: sessionCwd,
        env: {
          ...process.env,
          PLUGIN_ROOT: pluginRootDir,
          CODEX_HOME: codexHome,
          HOME: codexHome,
          TRACE_TO_LANGFUSE: "true",
          LANGFUSE_PUBLIC_KEY: "pk-lf-test",
          LANGFUSE_SECRET_KEY: "sk-lf-test",
          LANGFUSE_BASE_URL: `http://127.0.0.1:${port}`,
        },
        input: JSON.stringify({
          hook_event_name: "Stop",
          session_id: "sess-backlog",
          turn_id: "turn-2",
          transcript_path: rollout,
        }),
      });

      expect(code).toBe(0);
      expect(received).toHaveLength(2);
      expect(received[0]).toContain("turn-1");
      expect(received[0]).not.toContain("turn-2");
      expect(received[1]).toContain("turn-2");
      expect(fs.readFileSync(`${rollout}.langfuse`, "utf-8").trim()).toBe("turn-1");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("re-exports a rollout as a byte-identical payload so Langfuse deduplicates it", async () => {
    const codexHome = makeTempDir("lf-codex-home-");
    const sessionCwd = makeTempDir("lf-codex-cwd-");
    const sessionsDir = path.join(sessionCwd, "sessions", "2026", "06", "03");
    fs.mkdirSync(sessionsDir, { recursive: true });
    const rollout = path.join(sessionsDir, "rollout.jsonl");

    const event = (payload: Record<string, unknown>) =>
      JSON.stringify({ timestamp: "2026-06-03T12:00:00.000Z", type: "event_msg", payload });
    fs.writeFileSync(
      rollout,
      [
        JSON.stringify({
          timestamp: "2026-06-03T12:00:00.000Z",
          type: "session_meta",
          payload: { id: "sess-idem", cli_version: "0.155.1" },
        }),
        event({ type: "task_started", turn_id: "turn-idem" }),
        event({ type: "user_message", message: "What is 1 + 1?" }),
        event({ type: "agent_message", message: "1 + 1 = 2." }),
      ].join("\n") + "\n",
    );

    const runs: Buffer[][] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => {
        runs[runs.length - 1].push(decodedBody(req, chunks));
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        runs.push([]);
        fs.rmSync(`${rollout}.langfuse`, { force: true });
        const { code } = await runShellCommand(readHookCommand(), {
          cwd: sessionCwd,
          env: {
            ...process.env,
            PLUGIN_ROOT: pluginRootDir,
            CODEX_HOME: codexHome,
            HOME: codexHome,
            TRACE_TO_LANGFUSE: "true",
            LANGFUSE_PUBLIC_KEY: "pk-lf-test",
            LANGFUSE_SECRET_KEY: "sk-lf-test",
            LANGFUSE_BASE_URL: `http://127.0.0.1:${port}`,
          },
          input: JSON.stringify({
            hook_event_name: "Stop",
            session_id: "sess-idem",
            turn_id: "turn-idem",
            transcript_path: rollout,
          }),
        });
        expect(code).toBe(0);
      }

      expect(runs[0].length).toBeGreaterThan(0);
      expect(Buffer.concat(runs[1]).equals(Buffer.concat(runs[0]))).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("uses no shell syntax beyond the placeholder Codex substitutes itself", () => {
    expect(readHookCommand().replaceAll("${PLUGIN_ROOT}", "")).not.toContain("$");
  });
});
