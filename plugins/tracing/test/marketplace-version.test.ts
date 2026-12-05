import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

it("keeps the marketplace source tag and plugin versions aligned", () => {
  const marketplace = JSON.parse(
    fs.readFileSync(path.join(repoRoot, ".agents/plugins/marketplace.json"), "utf8"),
  );
  const manifest = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "plugins/tracing/.codex-plugin/plugin.json"), "utf8"),
  );
  const packageJson = JSON.parse(
    fs.readFileSync(path.join(repoRoot, "plugins/tracing/package.json"), "utf8"),
  );
  expect(manifest.version).toBe(packageJson.version);
  expect(marketplace.plugins[0].source.ref).toBe(`reliable-${packageJson.version}`);
});
