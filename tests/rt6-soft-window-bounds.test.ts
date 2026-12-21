import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfigFile } from "../src/config/operator.ts";
import { DEFAULT_SOFT_WINDOW, resolveGovernor } from "../src/context/governor.ts";
import { parsePriceCatalog, type PriceCatalog } from "../src/providers/price-catalog.ts";
import type { PriceCatalogSource } from "../src/providers/pricing.ts";
import { resolveNamedProvider } from "../src/runtime/provider-registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function parse(raw: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "rt6-soft-window-"));
  dirs.push(dir);
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify(raw));
  return readConfigFile(path)!;
}

test("degenerate softWindow values are rejected by config parsing and governor resolution", () => {
  for (const bad of [1, 999, Number.MAX_VALUE]) {
    expect(() => parse({ context: { softWindow: bad } })).toThrow("context.softWindow");
    expect(() => resolveGovernor({ softWindow: bad })).toThrow("softWindow");
  }
  expect(parse({ context: { softWindow: 1000 } }).config.context?.softWindow).toBe(1000);
  expect(resolveGovernor({ softWindow: 1000 }).soonTokens).toBe(450);
});

test("an invalid programmatic softWindow falls back to the default", () => {
  const COST = { text: { input: { price: 1 }, output: { price: 2 } } };
  const catalog: PriceCatalogSource = { catalog: parsePriceCatalog({ "opencode-go": { models: { bare: { cost: COST } } } }) as PriceCatalog, source: "snapshot" };
  for (const bad of [0, 999, NaN, Number.MAX_VALUE]) {
    const resolved = resolveNamedProvider("opencode-go", { "opencode-go": { apiKey: "k", softWindow: bad } }, { catalog, model: "bare", env: {} })!;
    expect(resolved.profile.governor?.softWindow).toBe(DEFAULT_SOFT_WINDOW);
    expect(() => resolveGovernor(resolved.profile.governor)).not.toThrow();
  }
});
