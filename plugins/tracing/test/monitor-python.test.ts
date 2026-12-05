import { execFileSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

it("runs delivery monitor pagination regressions", () => {
  const result = execFileSync(
    "python3",
    ["-m", "unittest", "discover", "-s", "plugins/tracing/scripts", "-p", "test_*.py"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  expect(result).toBe("");
});
