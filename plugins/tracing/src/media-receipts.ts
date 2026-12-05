import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";

export type MediaReceipt = {
  mediaId: string;
  sha256: string | null;
  traceId?: string;
  observationId?: string;
  field?: string;
  state: "uploaded" | "failed";
  updatedAt: string;
  error?: string;
};

/** One durable receipt per attachment, independent of the turn checkpoint. */
export class MediaReceiptLedger {
  private readonly directory: string;

  constructor(rolloutFile: string) {
    this.directory = `${rolloutFile}.langfuse-media`;
  }

  async record(receipt: MediaReceipt): Promise<void> {
    await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
    const name = createHash("sha256").update(receipt.mediaId).digest("hex");
    const destination = `${this.directory}/${name}.json`;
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
    if (!acquired) throw new Error(`Media receipt lock timed out: ${name}`);
    try {
      if (receipt.state === "failed") {
        const old = await fs.readFile(destination, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (old && (JSON.parse(old) as MediaReceipt).state === "uploaded") return;
      }
      const temporary = `${destination}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      try {
        const file = await fs.open(temporary, "wx", 0o600);
        try {
          await file.writeFile(JSON.stringify(receipt));
          await file.sync();
        } finally {
          await file.close();
        }
        await fs.rename(temporary, destination);
        const directory = await fs.open(this.directory, "r");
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
}
