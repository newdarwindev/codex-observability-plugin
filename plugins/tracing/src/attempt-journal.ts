// Source-only primitive. No existing hook, worker, rollout or retry path imports it.
import { constants } from "node:fs";
import { link, lstat, open, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

type RecordValue = { version: 1; binding: string; stage: string };
type Status = "missing" | "never-submitted" | "submission-uncertain" | "accepted-incomplete";

const keyPattern = /^[0-9a-f]{64}$/;
const stages = ["intent", "sending", "partial"] as const;
type Stage = (typeof stages)[number];

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}

/** Caller owns the existing private directory; keys and bindings are opaque SHA-256 IDs. */
export class AttemptJournal {
  constructor(private readonly directory: string) {}

  private async base(key: string, binding: string): Promise<string> {
    if (!keyPattern.test(key) || !keyPattern.test(binding)) {
      throw new Error("invalid journal key or binding");
    }
    const stat = await lstat(this.directory);
    if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) {
      throw new Error("journal requires a private owned directory");
    }
    return join(this.directory, key);
  }

  private async syncDirectory(): Promise<void> {
    const dir = await open(
      this.directory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }

  private async get(base: string, binding: string, stage: Stage): Promise<boolean> {
    let file;
    try {
      file = await open(
        base + "." + stage,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if (code(error) === "ENOENT") return false;
      throw error;
    }
    try {
      const info = await file.stat();
      if (
        !info.isFile() ||
        info.size > 1024 ||
        (info.mode & 0o077) !== 0 ||
        info.uid !== process.getuid?.()
      ) {
        throw new Error("unsafe attempt journal record");
      }
      const v: RecordValue = JSON.parse(await file.readFile("utf8"));
      if (v.version !== 1 || v.binding !== binding || v.stage !== stage) {
        throw new Error("attempt journal binding mismatch");
      }
      return true;
    } finally {
      await file.close();
    }
  }

  private async put(base: string, binding: string, stage: Stage): Promise<boolean> {
    const destination = base + "." + stage;
    const temporary = destination + "." + randomBytes(8).toString("hex") + ".tmp";
    const file = await open(temporary, "wx", 0o600);
    try {
      try {
        await file.writeFile(JSON.stringify({ version: 1, binding, stage }));
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        // Link is a same-filesystem, no-replace publication. The caller may
        // submit only after this invocation wins and fsyncs the directory.
        await link(temporary, destination);
      } catch (error) {
        if (code(error) !== "EEXIST" || !(await this.get(base, binding, stage))) throw error;
        return false;
      }
      await this.syncDirectory();
      return true;
    } finally {
      await unlink(temporary);
    }
  }

  /** Bind a batch without authorizing transport. Reopening this alone is safe. */
  async reserve(key: string, binding: string): Promise<void> {
    const base = await this.base(key, binding);
    await this.put(base, binding, "intent");
  }

  /** Exactly one process can cross the durable submission barrier for a key. */
  async claimSubmission(key: string, binding: string): Promise<boolean> {
    const base = await this.base(key, binding);
    if (!(await this.get(base, binding, "intent"))) throw new Error("missing attempt intent");
    // Even after a competing process's successful link is visible, make the
    // prerequisite durable before creating the sending barrier ourselves.
    await this.syncDirectory();
    return this.put(base, binding, "sending");
  }

  async recordPartial(key: string, binding: string): Promise<void> {
    const base = await this.base(key, binding);
    if (!(await this.get(base, binding, "sending"))) throw new Error("missing submission barrier");
    await this.put(base, binding, "partial");
  }

  /** Observational only; callers still must claimSubmission before doing I/O. */
  async read(key: string, binding: string): Promise<Status> {
    const base = await this.base(key, binding);
    const present = new Set<Stage>();
    // Read descendants first: writers publish in dependency order and no stage
    // is deleted, so existing descendants imply their prerequisites are visible.
    for (const stage of [...stages].reverse()) {
      if (await this.get(base, binding, stage)) present.add(stage);
    }
    if (
      (present.has("partial") && !present.has("sending")) ||
      (present.has("sending") && !present.has("intent"))
    ) {
      throw new Error("missing attempt journal predecessor");
    }
    if (present.has("partial")) return "accepted-incomplete";
    if (present.has("sending")) return "submission-uncertain";
    if (present.has("intent")) return "never-submitted";
    return "missing";
  }
}
