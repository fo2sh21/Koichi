import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowFromLimits } from "../src/context/governor.ts";
import { readConfigFile } from "../src/config/operator.ts";
import { lookupLimits, parsePriceCatalog, type PriceCatalog } from "../src/providers/price-catalog.ts";
import type { PriceCatalogSource } from "../src/providers/pricing.ts";
import { resolveNamedProvider } from "../src/runtime/provider-registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const COST = { text: { input: { price: 1 }, output: { price: 2 } } };
const RAW = {
  "opencode-go": {
    models: {
      big: { cost: COST, limit: { context: 1_048_576, output: 131_072 } },
      small: { cost: COST, limit: { context: 128_000, output: 16_000 } },
      bare: { cost: COST },
      junk: { cost: COST, limit: { context: -5 } },
    },
  },
};
const catalog: PriceCatalogSource = { catalog: parsePriceCatalog(RAW) as PriceCatalog, source: "snapshot" };
const resolve = (cfg: Record<string, unknown> = {}, model = "big") =>
  resolveNamedProvider("opencode-go", { "opencode-go": { apiKey: "k", ...cfg } }, { catalog, model, env: {} })!.profile;

describe("model context windows", () => {
  test("the catalog keeps valid context limits only", () => {
    expect(lookupLimits(catalog.catalog, "opencode-go", "big")).toEqual({ context: 1_048_576, output: 131_072 });
    expect(lookupLimits(catalog.catalog, "opencode-go", "bare")).toBeUndefined();
    expect(lookupLimits(catalog.catalog, "opencode-go", "junk")).toBeUndefined();
    expect(lookupLimits(catalog.catalog, "anthropic", "big")).toBeUndefined();
  });

  test("the window reserves output, at most a quarter of the context", () => {
    expect(windowFromLimits({ context: 1_048_576, output: 131_072 })).toBe(917_504);
    expect(windowFromLimits({ context: 128_000, output: 16_000 })).toBe(112_000);
    expect(windowFromLimits({ context: 128_000, output: 16_000 }, 8_000)).toBe(120_000);
    expect(windowFromLimits({ context: 200_000, output: 64_000 })).toBe(150_000);
    expect(windowFromLimits({ context: 32_000 })).toBe(32_000);
  });

  test("a resolved provider gets its model's window unless one is set", () => {
    expect(resolve().governor?.effectiveWindow).toBe(917_504);
    expect(resolve({}, "small").governor?.effectiveWindow).toBe(112_000);
    expect(resolve({}, "bare").governor?.effectiveWindow).toBeUndefined();
    expect(resolve({ effectiveWindow: 40_000 }).governor?.effectiveWindow).toBe(40_000);
    expect(resolve({ effectiveWindow: 40_000 }, "bare").governor?.effectiveWindow).toBe(40_000);
  });

  test("a catalog without limits falls back to the bundled snapshot's limits", () => {
    const stale: PriceCatalogSource = { catalog: { "opencode-go": { models: { "muse-spark-1.3-contributor": { cost: COST } } } } as PriceCatalog, source: "cache" };
    const profile = resolveNamedProvider("opencode-go", { "opencode-go": { apiKey: "k" } }, { catalog: stale, model: "muse-spark-1.3-contributor", env: {} })!.profile;
    expect(profile.governor?.effectiveWindow).toBe(917_504);
  });

  test("operator config validates effectiveWindow", () => {
    const dir = mkdtempSync(join(tmpdir(), "model-window-"));
    dirs.push(dir);
    const good = join(dir, "good.json");
    writeFileSync(good, JSON.stringify({ providers: { "opencode-go": { effectiveWindow: 64_000 } } }), "utf8");
    expect(readConfigFile(good)?.config.providers?.["opencode-go"]?.effectiveWindow).toBe(64_000);
    const bad = join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ providers: { "opencode-go": { effectiveWindow: 0 } } }), "utf8");
    expect(() => readConfigFile(bad)).toThrow(/providers\.opencode-go\.effectiveWindow/);
  });
});
