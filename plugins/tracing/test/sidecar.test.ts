import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { loadUploadedTurnIds, markTurnUploaded } from "../src/sidecar.js";

describe("turn checkpoints", () => {
  it("keeps each turn exactly once across concurrent retry writers", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "langfuse-checkpoints-"));
    try {
      const rollout = path.join(root, "rollout.jsonl");
      await Promise.all(
        Array.from({ length: 20 }, (_, index) => markTurnUploaded(rollout, `turn-${index % 10}`)),
      );
      expect(await loadUploadedTurnIds(rollout)).toEqual(
        new Set(Array.from({ length: 10 }, (_, index) => `turn-${index}`)),
      );
      expect((await fs.stat(`${rollout}.langfuse`)).mode & 0o777).toBe(0o600);
      expect(await fs.readdir(root)).toEqual(["rollout.jsonl.langfuse"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
