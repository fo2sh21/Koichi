import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SOFT_WINDOW, decideLevel, resolveGovernor } from "../src/context/governor.ts";
import { mergeConfigs, readConfigFile } from "../src/config/operator.ts";
import { parsePriceCatalog, type PriceCatalog } from "../src/providers/price-catalog.ts";
import type { PriceCatalogSource } from "../src/providers/pricing.ts";
import { resolveNamedProvider } from "../src/runtime/provider-registry.ts";
import { describeWindow, windowView } from "../src/runtime/doctor/env/windows.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "soft-window-"));
  dirs.push(d);
  return d;
};

const COST = { text: { input: { price: 1 }, output: { price: 2 } } };
const catalog: PriceCatalogSource = {
  catalog: parsePriceCatalog({
    "opencode-go": { models: { big: { cost: COST, limit: { context: 1_048_576, output: 131_072 } }, bare: { cost: COST } } },
  }) as PriceCatalog,
  source: "snapshot",
};
const resolve = (cfg: Record<string, unknown> = {}, model = "big", softWindow?: number) =>
  resolveNamedProvider("opencode-go", { "opencode-go": { apiKey: "k", ...cfg } }, { catalog, model, env: {}, ...(softWindow !== undefined ? { softWindow } : {}) })!.profile;

const parse = (raw: unknown) => {
  const path = join(tmp(), "config.json");
  writeFileSync(path, JSON.stringify(raw));
  return readConfigFile(path)!;
};

describe("governor soft window", () => {
  test("thresholds come from the smaller of the model window and the soft window", () => {
    const cfg = resolveGovernor({ effectiveWindow: 900_000, softWindow: 200_000 });
    expect(cfg).toEqual({ effectiveWindow: 200_000, reminderTokens: 200_000, soonTokens: 90_000, nowTokens: 170_000 });
    expect(resolveGovernor({ effectiveWindow: 100_000, softWindow: 200_000 }).nowTokens).toBe(85_000);
  });

  test("a model with no known window still compacts on the soft window", () => {
    const cfg = resolveGovernor({ softWindow: 200_000 });
    expect(cfg.nowTokens).toBe(170_000);
    expect(decideLevel(cfg, 180_000, 0).action).toBe("compact_now");
  });

  test("an invalid soft window is refused", () => {
    expect(() => resolveGovernor({ softWindow: 0 })).toThrow("softWindow");
    expect(() => resolveGovernor({ softWindow: 1.5 })).toThrow("softWindow");
  });
});

describe("soft window config", () => {
  test("context.softWindow and providers.<name>.softWindow parse", () => {
    const f = parse({ context: { softWindow: 300_000, other: 1 }, providers: { "opencode-go": { softWindow: 150_000 } } });
    expect(f.config.context).toEqual({ softWindow: 300_000 });
    expect(f.config.providers?.["opencode-go"]?.softWindow).toBe(150_000);
    expect(f.warnings.some((w) => w.includes('"context.other"'))).toBe(true);
  });

  test("a non-integer soft window is an error", () => {
    expect(() => parse({ context: { softWindow: "big" } })).toThrow("context.softWindow must be a positive integer");
    expect(() => parse({ providers: { x: { baseUrl: "http://localhost:1", softWindow: -1 } } })).toThrow("providers.x.softWindow");
  });

  test("a later layer's context wins", () => {
    expect(mergeConfigs({ context: { softWindow: 300_000 } }, { context: { softWindow: 120_000 } }).context).toEqual({ softWindow: 120_000 });
  });
});

describe("resolved provider soft window", () => {
  test("defaults to 200k and keeps the model's real window", () => {
    const g = resolve().governor!;
    expect(g.softWindow).toBe(DEFAULT_SOFT_WINDOW);
    expect(g.effectiveWindow).toBe(917_504);
  });

  test("the provider's own setting beats the global one, which beats the default", () => {
    expect(resolve({}, "big", 300_000).governor?.softWindow).toBe(300_000);
    expect(resolve({ softWindow: 120_000 }, "big", 300_000).governor?.softWindow).toBe(120_000);
  });

  test("a model with no catalog limits gets the soft window only", () => {
    expect(resolve({}, "bare").governor).toEqual({ softWindow: DEFAULT_SOFT_WINDOW });
  });
});

describe("doctor window line", () => {
  test("shows the model window, the soft window and the thresholds", () => {
    const w = windowView(tmp(), { providers: { "opencode-go": { effectiveWindow: 917_504 } } }, OPENCODE_GO, "opencode-go", "big");
    expect(describeWindow(w)).toBe("model window 918k, soft window 200k, compacts at 90k/170k");
  });

  test("says when the model window is unknown", () => {
    const w = windowView(tmp(), { context: { softWindow: 100_000 } }, OPENCODE_GO, "opencode-go", "no-such-model");
    expect(describeWindow(w)).toBe("model window unknown, soft window 100k, compacts at 45k/85k");
  });
});
