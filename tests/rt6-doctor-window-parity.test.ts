import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { resolveGovernor } from "../src/context/governor.ts";
import { resolveNamedProvider } from "../src/runtime/provider-registry.ts";
import { collectRealEnvContext } from "../src/runtime/doctor/env/context.ts";
import { checkDefaultProvider } from "../src/runtime/doctor/env/setup.ts";
import { describeWindow, windowView } from "../src/runtime/doctor/env/windows.ts";
import { ANTHROPIC } from "../src/providers/profiles.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function makeTemp() {
  const base = mkdtempSync(join(tmpdir(), "rt6-doctor-window-"));
  dirs.push(base);
  const stateDir = join(base, "state");
  const configPath = join(base, "config.json");
  mkdirSync(stateDir, { recursive: true });
  return { base, stateDir, configPath };
}

test("doctor reports the pinned model in config.provider and its window", async () => {
  const { stateDir, configPath } = makeTemp();
  const cfg = {
    provider: "anthropic/claude-haiku-4-5-20251001",
    providers: { anthropic: { apiKey: "test-key" } },
  };
  writeFileSync(configPath, JSON.stringify(cfg));
  const db = openLog(":memory:");
  try {
    const ctx = await collectRealEnvContext({ stateDir, harnessRoot: "", configPath, db });
    const check = checkDefaultProvider(ctx);
    const runtime = resolveNamedProvider("anthropic", cfg.providers, { stateDir, model: "claude-haiku-4-5-20251001", env: {} })!;
    const g = resolveGovernor(runtime.profile.governor);
    expect(g.effectiveWindow).toBe(150_000);
    expect(check.message).toContain("model claude-haiku-4-5-20251001");
    expect(check.message).toContain("model window 150k");
  } finally {
    db.close();
  }
});

test("doctor uses the custom provider dialect and pricing mapping for its window", async () => {
  const { stateDir, configPath } = makeTemp();
  const cfg = {
    provider: "my-claude",
    providers: { "my-claude": { baseUrl: "http://localhost:1234/v1", apiKey: "test-key", dialect: "anthropic", model: "claude-opus-5-5", softWindow: 1_000_000 } },
    pricing: { providers: { "my-claude": "anthropic" } },
  };
  writeFileSync(configPath, JSON.stringify(cfg));
  const db = openLog(":memory:");
  try {
    const ctx = await collectRealEnvContext({ stateDir, harnessRoot: "", configPath, db });
    const docWindow = ctx.contextWindow!("my-claude")!;
    const runtime = resolveNamedProvider("my-claude", cfg.providers, { stateDir, pricing: cfg.pricing, softWindow: 1_000_000, env: {} })!;
    const g = resolveGovernor(runtime.profile.governor);
    expect(docWindow.real).toBe(runtime.profile.governor?.effectiveWindow ?? null);
    expect(docWindow.soonTokens ?? null).toBe(g.soonTokens ?? null);
    expect(docWindow.nowTokens ?? null).toBe(g.nowTokens ?? null);
  } finally {
    db.close();
  }
});

test("doctor honors OPENCODE_GO_MODEL when reporting the model and window", async () => {
  const { stateDir, configPath } = makeTemp();
  const cfg = { provider: "opencode-go", providers: { "opencode-go": { apiKey: "test-key" } } };
  writeFileSync(configPath, JSON.stringify(cfg));
  const prev = process.env.OPENCODE_GO_MODEL;
  process.env.OPENCODE_GO_MODEL = "iceman-contributor-free";
  const db = openLog(":memory:");
  try {
    const ctx = await collectRealEnvContext({ stateDir, harnessRoot: "", configPath, db });
    const runtime = resolveNamedProvider("opencode-go", cfg.providers, { stateDir, env: { OPENCODE_GO_MODEL: "iceman-contributor-free" } })!;
    const docWindow = ctx.contextWindow!("opencode-go")!;
    expect(ctx.defaultModel("opencode-go")).toBe("iceman-contributor-free");
    expect(docWindow.real).toBe(runtime.profile.governor?.effectiveWindow ?? null);
  } finally {
    if (prev === undefined) delete process.env.OPENCODE_GO_MODEL;
    else process.env.OPENCODE_GO_MODEL = prev;
    db.close();
  }
});

test("describeWindow mentions the reminder threshold when it fires before soonTokens", () => {
  const { stateDir } = makeTemp();
  const w = windowView(stateDir, { context: { softWindow: 600_000 } }, { ...ANTHROPIC, governor: { effectiveWindow: 936_000 } }, "anthropic", "claude-opus-5-5");
  const text = describeWindow(w);
  expect(text).toContain("200k");
});

test("windowView falls back to profile.governor.softWindow", () => {
  const { stateDir } = makeTemp();
  const w = windowView(stateDir, undefined, { ...ANTHROPIC, governor: { effectiveWindow: 936_000, softWindow: 100_000 } }, "anthropic", "claude-opus-5-5");
  expect(w.soft).toBe(100_000);
});
