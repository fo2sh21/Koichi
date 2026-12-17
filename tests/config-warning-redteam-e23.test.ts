import { defaultCatalog } from "../src/tools/catalog.ts";
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runPricingShowCommand } from "../src/runtime/pricing-cmd.ts";

const ESC = String.fromCharCode(27);

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "lma-e2-3-"));
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

test("pricing warnings from user config do not carry raw ESC to stderr", () => {
  const { base, root, stateDir } = scratch();
  const evil = `${ESC}[2Jevil`;
  writeFileSync(join(base, "config.json"), JSON.stringify({ approvals: { allow: [evil] } }), "utf8");
  const lines: string[] = [];
  runPricingShowCommand("opencode-go/unknown-model-xyz", { knownTools: defaultCatalog().knownTools, stateDir, projectRoot: root, writeErr: (l) => lines.push(l) });
  const joined = lines.join("\n");
  expect(joined.includes(ESC)).toBe(false);
});
