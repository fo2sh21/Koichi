import { defaultCatalog } from "../src/tools/catalog.ts";
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runPricingShowCommand } from "../src/runtime/pricing-cmd.ts";

const ESC = String.fromCharCode(27);

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "lma-e2-2-"));
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { root, stateDir };
}

test("pricing show does not echo raw ESC from the model spec", () => {
  const { root, stateDir } = scratch();
  const evil = `${ESC}[2J`;
  const res = runPricingShowCommand(`${evil}/model`, { knownTools: defaultCatalog().knownTools, stateDir, projectRoot: root });
  expect(res.output.includes(ESC)).toBe(false);
});

test("pricing warnings do not carry raw ESC to stderr", () => {
  const { root, stateDir } = scratch();
  const evil = `${ESC}]8;;http://evil${String.fromCharCode(7)}click`;
  const lines: string[] = [];
  const res = runPricingShowCommand(`${evil}/model`, { knownTools: defaultCatalog().knownTools, stateDir, projectRoot: root, writeErr: (l) => lines.push(l) });
  expect(res.output.includes(ESC)).toBe(false);
  expect(lines.some((l) => l.includes(ESC))).toBe(false);
});
