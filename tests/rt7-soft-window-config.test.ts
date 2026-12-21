import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfigFile } from "../src/config/operator.ts";
import { resolveGovernor } from "../src/context/governor.ts";
import { resolveCliLiveOptions } from "../src/runtime/cli-live.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setupConfig(cfg: unknown) {
  const base = mkdtempSync(join(tmpdir(), "rt7-a6-"));
  dirs.push(base);
  const stateDir = join(base, "state");
  const proj = join(base, "proj");
  const cfgPath = join(base, "config.json");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(proj, { recursive: true });
  writeFileSync(cfgPath, JSON.stringify(cfg));
  return { stateDir, proj, cfgPath };
}

test("invariant 5: resolveCliLiveOptions crashes (throws) instead of handling bad context.softWindow=500", () => {
  const { stateDir, proj, cfgPath } = setupConfig({ context: { softWindow: 500 } });
  const prev = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = cfgPath;
  try {
    expect(() => resolveCliLiveOptions(defaultCatalog(), [], stateDir, proj)).not.toThrow();
  } finally {
    if (prev === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prev;
  }
});

test("providers.<name>.effectiveWindow allows degenerate values (1) and unsafe integers (1e30)", () => {
  const { cfgPath } = setupConfig({ providers: { local: { baseUrl: "http://localhost:1", effectiveWindow: 1 } } });
  expect(() => readConfigFile(cfgPath)).toThrow();
  expect(() => resolveGovernor({ effectiveWindow: Number.MAX_VALUE })).toThrow();
});
