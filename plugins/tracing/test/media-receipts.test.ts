import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { MediaReceiptLedger } from "../src/media-receipts.js";

describe("media receipt ledger", () => {
  it("persists a successful retry and does not regress it to failed", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "langfuse-media-receipts-"));
    try {
      const rollout = path.join(root, "rollout.jsonl");
      const ledger = new MediaReceiptLedger(rollout);
      const common = {
        mediaId: "media-1",
        sha256: "abc123",
        traceId: "trace-1",
        observationId: "observation-1",
        field: "input",
        updatedAt: "2026-12-05T00:00:00.000Z",
      };
      await ledger.record({ ...common, state: "failed", error: "storage unavailable" });
      await ledger.record({ ...common, state: "uploaded" });
      await ledger.record({ ...common, state: "failed", error: "late retry failed" });
      const directory = `${rollout}.langfuse-media`;
      const names = await fs.readdir(directory);
      expect(names).toHaveLength(1);
      expect(JSON.parse(await fs.readFile(path.join(directory, names[0]), "utf8"))).toEqual({
        ...common,
        state: "uploaded",
      });
      expect((await fs.stat(path.join(directory, names[0]))).mode & 0o777).toBe(0o600);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
