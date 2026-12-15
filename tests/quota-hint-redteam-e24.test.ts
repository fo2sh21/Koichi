import { defaultCatalog } from "../src/tools/catalog.ts";
import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runQuotaCommand } from "../src/runtime/quota-cmd.ts";

const ESC = String.fromCharCode(27);

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "lma-e2-4-"));
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, root, stateDir };
}

test("quota error hint from provider is sanitized before stdout", async () => {
  const { base, root, stateDir } = scratch();
  writeFileSync(
    join(base, "config.json"),
    JSON.stringify({ provider: "deepseek", providers: { deepseek: { apiKey: "x" } } }),
    "utf8",
  );
  const evil = `${ESC}[2J`;
  const res = await runQuotaCommand({ knownTools: defaultCatalog().knownTools, stateDir, projectRoot: root }, async () => ({
    source: "deepseek",
    fetchedAtMs: Date.now(),
    error: { kind: "auth", hint: `bad ${evil} key` },
  }));
  expect(res.output.includes(ESC)).toBe(false);
});
