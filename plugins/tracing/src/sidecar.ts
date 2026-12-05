import * as fs from "node:fs/promises";
import { randomBytes } from "node:crypto";
import * as path from "node:path";

/**
 * The `Stop` hook reads the rollout file again after each Codex turn.
 * The sidecar file (`<rolloutFile>.langfuse`) holds the ids of the sent turns.
 * The hook adds an id only after a flush. Retry a turn that has no id.
 */
export async function loadUploadedTurnIds(rolloutFile: string): Promise<Set<string>> {
  try {
    const data = await fs.readFile(`${rolloutFile}.langfuse`, "utf-8");
    return new Set(data.split("\n").filter(Boolean));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
}

export async function markTurnUploaded(rolloutFile: string, turnId: string): Promise<void> {
  const destination = `${rolloutFile}.langfuse`;
  const lock = `${destination}.lock`;
  let acquired = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await fs.mkdir(lock);
      acquired = true;
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const age = Date.now() - (await fs.stat(lock)).mtimeMs;
      if (age > 60_000) await fs.rm(lock, { recursive: true, force: true });
      else await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  if (!acquired) throw new Error(`Turn checkpoint lock timed out: ${path.basename(rolloutFile)}`);
  try {
    const uploaded = await loadUploadedTurnIds(rolloutFile);
    if (uploaded.has(turnId)) return;
    uploaded.add(turnId);
    const temporary = `${destination}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      const file = await fs.open(temporary, "wx", 0o600);
      try {
        await file.writeFile(`${[...uploaded].join("\n")}\n`);
        await file.sync();
      } finally {
        await file.close();
      }
      await fs.rename(temporary, destination);
      const directory = await fs.open(path.dirname(destination), "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } finally {
      await fs.rm(temporary, { force: true });
    }
  } finally {
    await fs.rm(lock, { recursive: true, force: true });
  }
}
