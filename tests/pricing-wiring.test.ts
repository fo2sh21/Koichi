import { defaultRegistry } from "../src/tools/registry.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PricingConfig } from "../src/config/pricing-config.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import { runGraph } from "../src/graph/executor.ts";
import { buildDirectGraph } from "../src/graph/nodes.ts";
import { assembleResponse } from "../src/providers/assemble.ts";
import { createOpenAICompatProvider } from "../src/providers/openai-compat.ts";
import type { PriceCatalog } from "../src/providers/price-catalog.ts";
import { priceTurnWithSource, type PriceCatalogSource } from "../src/providers/pricing.ts";
import { DEEPSEEK, OPENCODE_GO, localProfile, type DialectProfile } from "../src/providers/profiles.ts";
import type { CompiledRequest } from "../src/providers/types.ts";
import { auditRun, replayRun, runCli } from "../src/runtime/cli.ts";
import { runPricingRefreshCommand, runPricingShowCommand } from "../src/runtime/pricing-cmd.ts";
import { loadRegistryPriceCatalog, resolveNamedProvider } from "../src/runtime/provider-registry.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setupDir(config?: Record<string, unknown>): { base: string; state: string; proj: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-pricing-wire-"));
  dirs.push(base);
  const state = join(base, "state");
  const proj = join(base, "proj");
  mkdirSync(state, { recursive: true });
  mkdirSync(proj, { recursive: true });
  if (config !== undefined) {
    writeFileSync(join(base, "config.json"), JSON.stringify(config), "utf8");
  }
  return { base, state, proj };
}

function jsonResponse(obj: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

const SAMPLE_CATALOG: PriceCatalog = {
  deepseek: {
    models: {
      "deepseek-chat": {
        cost: {
          text: {
            input: {
              price: 1,
              cache: { read: 0.1, write: 1.5 },
              overrides: [{ when: { context: { gt: 1000 } }, price: 2 }],
            },
            output: { price: 4 },
          },
          multipliers: [{ when: { utc_hours: { gte: "01:00", lt: "04:00" } }, factor: 2 }],
        },
      },
    },
  },
  openrouter: {
    models: {
      "qwen/qwen3": {
        cost: {
          text: {
            input: { price: 0.5, cache: { read: 0.05 } },
            output: { price: 1.5 },
          },
        },
      },
    },
  },
};

const OFFPEAK_MS = Date.UTC(2026, 10, 19, 5, 0, 0);
const PEAK_MS = Date.UTC(2026, 10, 19, 2, 0, 0);

describe("priceTurnWithSource order and rules", () => {
  test("precedence: provider > config > catalog; snapshot source; unknown -> null", () => {
    const reportingProfile: DialectProfile = { ...DEEPSEEK, reportsPrice: true };
    const pricing: PricingConfig = {
      models: {
        "deepseek/deepseek-chat": { input: 10, output: 20 },
      },
    };
    const fetchedCatalog: PriceCatalogSource = { catalog: SAMPLE_CATALOG, source: "fetched" };
    const snapshotCatalog: PriceCatalogSource = { catalog: SAMPLE_CATALOG, source: "snapshot" };
    const cacheCatalog: PriceCatalogSource = { catalog: SAMPLE_CATALOG, source: "cache" };

    const withList = priceTurnWithSource(
      { inputTokens: 1_000_000, outputTokens: 0, listCostUsd: 0.77, providerCostUsd: 0.88 },
      { profile: reportingProfile, model: "deepseek-chat", pricing, catalog: fetchedCatalog, nowMs: OFFPEAK_MS },
    );
    expect(withList).toEqual({ usd: 0.77, source: "provider" });

    const withReports = priceTurnWithSource(
      { inputTokens: 1_000_000, outputTokens: 0, providerCostUsd: 0.88 },
      { profile: reportingProfile, model: "deepseek-chat", pricing, catalog: fetchedCatalog, nowMs: OFFPEAK_MS },
    );
    expect(withReports).toEqual({ usd: 0.88, source: "provider" });

    const fromConfig = priceTurnWithSource(
      { inputTokens: 1000, cacheReadTokens: 400, cacheWriteTokens: 100, outputTokens: 200 },
      { profile: DEEPSEEK, model: "deepseek-chat", pricing, catalog: fetchedCatalog, nowMs: OFFPEAK_MS },
    );
    expect(fromConfig.source).toBe("config");
    expect(fromConfig.usd).toBeCloseTo((600 * 10 + 400 * 10 + 100 * 10 + 200 * 20) / 1_000_000, 12);

    const fromCatalog = priceTurnWithSource(
      { inputTokens: 1000, cacheReadTokens: 400, cacheWriteTokens: 100, outputTokens: 200 },
      { profile: DEEPSEEK, model: "deepseek-chat", catalog: fetchedCatalog, nowMs: OFFPEAK_MS },
    );
    expect(fromCatalog.source).toBe("catalog");
    expect(fromCatalog.usd).toBeCloseTo((600 * 1 + 400 * 0.1 + 100 * 1.5 + 200 * 4) / 1_000_000, 12);

    const fromCache = priceTurnWithSource(
      { inputTokens: 1000, cacheReadTokens: 0, outputTokens: 0 },
      { profile: DEEPSEEK, model: "deepseek-chat", catalog: cacheCatalog, nowMs: OFFPEAK_MS },
    );
    expect(fromCache).toEqual({ usd: 0.001, source: "catalog" });

    const fromSnapshot = priceTurnWithSource(
      { inputTokens: 1000, cacheReadTokens: 0, outputTokens: 0 },
      { profile: DEEPSEEK, model: "deepseek-chat", catalog: snapshotCatalog, nowMs: OFFPEAK_MS },
    );
    expect(fromSnapshot).toEqual({ usd: 0.001, source: "snapshot" });

    const unknown = priceTurnWithSource(
      { inputTokens: 1000, outputTokens: 200 },
      { profile: DEEPSEEK, model: "no-such-model", catalog: fetchedCatalog, nowMs: OFFPEAK_MS },
    );
    expect(unknown).toEqual({ usd: null });

    const badTokens = priceTurnWithSource(
      { inputTokens: 100, cacheReadTokens: 200, outputTokens: 10 },
      { profile: DEEPSEEK, model: "deepseek-chat", pricing, nowMs: OFFPEAK_MS },
    );
    expect(badTokens).toEqual({ usd: null });

    const nonFinite = priceTurnWithSource(
      { inputTokens: Number.NaN, outputTokens: 10 },
      { profile: DEEPSEEK, model: "deepseek-chat", catalog: fetchedCatalog, nowMs: OFFPEAK_MS },
    );
    expect(nonFinite).toEqual({ usd: null });
  });

  test("contextTokens includes cacheReadTokens only when cachedInsideInput is false/unset", () => {
    const catalog: PriceCatalogSource = { catalog: SAMPLE_CATALOG, source: "fetched" };
    const inside = priceTurnWithSource(
      { inputTokens: 900, cacheReadTokens: 300, outputTokens: 0 },
      { profile: DEEPSEEK, model: "deepseek-chat", catalog, nowMs: OFFPEAK_MS },
    );
    expect(inside.usd).toBeCloseTo((600 * 1 + 300 * 0.1) / 1_000_000, 12);

    const outsideProfile: DialectProfile = { ...DEEPSEEK, cachedInsideInput: false };
    const outside = priceTurnWithSource(
      { inputTokens: 900, cacheReadTokens: 300, outputTokens: 0 },
      { profile: outsideProfile, model: "deepseek-chat", catalog, nowMs: OFFPEAK_MS },
    );
    expect(outside.usd).toBeCloseTo((900 * 2 + 300 * 0.1) / 1_000_000, 12);
  });

  test("pricing.providers maps custom provider name to catalog provider", () => {
    const catalog: PriceCatalogSource = { catalog: SAMPLE_CATALOG, source: "fetched" };
    const custom = localProfile("http://127.0.0.1:9/v1", { id: "my-or" });
    const pricing: PricingConfig = { providers: { "my-or": "openrouter" } };

    const res = priceTurnWithSource(
      { inputTokens: 1000, cacheReadTokens: 200, outputTokens: 100 },
      { profile: custom, model: "qwen/qwen3", pricing, catalog, nowMs: OFFPEAK_MS },
    );
    expect(res.source).toBe("catalog");
    expect(res.usd).toBeCloseTo((1000 * 0.5 + 200 * 0.05 + 100 * 1.5) / 1_000_000, 12);
  });
});

describe("provider usage priceSource and replay/audit compatibility", () => {
  test("openai-compat sets priceSource next to priceUsd and replay/audit ignore it", async () => {
    const catalog: PriceCatalogSource = { catalog: SAMPLE_CATALOG, source: "snapshot" };
    const provider = createOpenAICompatProvider(DEEPSEEK, {
      apiKey: "test-key",
      catalog,
      fetchImpl: (async () =>
        jsonResponse({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_cache_hit_tokens: 400 },
        })) as unknown as typeof fetch,
      random: () => 0.5,
      nowMs: () => PEAK_MS,
      sleep: async () => {},
    });

    const req: CompiledRequest = { body: { model: "deepseek-chat", messages: [{ role: "user", content: "hi" }] }, toolNames: [] };
    const resp = await assembleResponse(provider.send(req, new AbortController().signal), { toolNames: [] });
    expect(resp.usage?.priceSource).toBe("snapshot");
    expect(resp.usage?.priceUsd).toBeCloseTo(((600 * 1 + 400 * 0.1 + 200 * 4) * 2) / 1_000_000, 12);

    const { state, proj } = setupDir();
    const db = openLog(":memory:");
    try {
      const wrapped = createOpenAICompatProvider(DEEPSEEK, {
        apiKey: "test-key",
        catalog,
        fetchImpl: (async () =>
          jsonResponse({
            choices: [{ message: { role: "assistant", content: "done" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_cache_hit_tokens: 400 },
          })) as unknown as typeof fetch,
        random: () => 0.5,
        nowMs: () => PEAK_MS,
        sleep: async () => {},
      });
      const out = await runGraph(db, "run-src", buildDirectGraph({ id: "g", prompt: "hi" }), {
        mode: "build",
        projectRoot: proj,
        stateDir: state,
        provider: wrapped,
        profile: DEEPSEEK,
        model: "deepseek-chat",
      });
      expect(out.status).toBe("succeeded");

      const modelResp = readRun(db, "run-src").find((e) => e.kind === "model.response")!;
      const payload = JSON.parse(modelResp.payload) as { usage?: { priceUsd?: number; priceSource?: string } };
      expect(payload.usage?.priceSource).toBe("snapshot");
      expect(payload.usage?.priceUsd).toBeCloseTo(resp.usage!.priceUsd!, 12);

      const replay = replayRun(db, "run-src");
      expect(replay.status).toBe("succeeded");
      expect(replay.estimatedCostUsd).toBeCloseTo(resp.usage!.priceUsd!, 12);

      const audit = auditRun(db, "run-src", state, defaultRegistry());
      expect(audit.ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("resolveNamedProvider passes catalog and config pricing when provided", async () => {
    const catalog: PriceCatalogSource = { catalog: SAMPLE_CATALOG, source: "fetched" };
    const pricing: PricingConfig = { models: { "deepseek/deepseek-chat": { input: 3, output: 6 } } };
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      jsonResponse({
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1000, completion_tokens: 500 },
      })) as unknown as typeof fetch;
    try {
      const named = resolveNamedProvider("deepseek", { deepseek: { apiKey: "k" } }, { catalog, pricing });
      const resp = await assembleResponse(
        named!.provider.send({ body: { model: "deepseek-chat", messages: [] }, toolNames: [] }, new AbortController().signal),
        { toolNames: [] },
      );
      expect(resp.usage?.priceSource).toBe("config");
      expect(resp.usage?.priceUsd).toBeCloseTo((1000 * 3 + 500 * 6) / 1_000_000, 12);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

describe("pricing registry wiring and CLI commands", () => {
  test("loadRegistryPriceCatalog respects fetchEnabled flags and formats stderr warnings", async () => {
    const { state } = setupDir();
    let calls = 0;
    const warnings: string[] = [];
    const disabled = loadRegistryPriceCatalog({
      stateDir: state,
      pricing: { fetch: false },
      fetch: (async () => {
        calls++;
        return jsonResponse(SAMPLE_CATALOG);
      }) as unknown as typeof fetch,
      writeErr: (line) => warnings.push(line),
    });
    expect(disabled.source).toBe("snapshot");
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(0);

    const prevDisable = process.env.HARNESS_DISABLE_PRICE_FETCH;
    delete process.env.HARNESS_DISABLE_PRICE_FETCH;
    try {
      const { state: s2 } = setupDir();
      loadRegistryPriceCatalog({
        stateDir: s2,
        fetch: (async () => jsonResponse({ error: "fail" }, 500)) as unknown as typeof fetch,
        writeErr: (line) => warnings.push(line),
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(warnings).toEqual(["pricing: price catalog fetch failed: status 500; using snapshot prices"]);
    } finally {
      if (prevDisable === undefined) delete process.env.HARNESS_DISABLE_PRICE_FETCH;
      else process.env.HARNESS_DISABLE_PRICE_FETCH = prevDisable;
    }
  });

  test("pricing refresh prints status on success and exits 1 after warning on failure", async () => {
    const { state, proj } = setupDir({ pricing: { url: "https://mock.local/prices.json" } });
    const fixedNow = Date.UTC(2026, 10, 19, 12, 0, 0);
    const warnings: string[] = [];

    const ok = await runPricingRefreshCommand({ knownTools: defaultCatalog().knownTools,
      stateDir: state,
      projectRoot: proj,
      nowMs: () => fixedNow,
      writeErr: (line) => warnings.push(line),
      fetch: (async (input: string | URL | Request) => {
        expect(String(input)).toBe("https://mock.local/prices.json");
        return jsonResponse(SAMPLE_CATALOG, 200, { etag: '"v1"' });
      }) as unknown as typeof fetch,
    });
    expect(ok.exitCode).toBe(0);
    expect(ok.output).toBe(`prices: fetched, fetched ${new Date(fixedNow).toISOString()}, 2 models`);
    expect(warnings).toEqual([]);

    const fail = await runPricingRefreshCommand({ knownTools: defaultCatalog().knownTools,
      stateDir: state,
      projectRoot: proj,
      nowMs: () => fixedNow + 1000,
      writeErr: (line) => warnings.push(line),
      fetch: (async () => jsonResponse({ oops: true }, 503)) as unknown as typeof fetch,
    });
    expect(fail.exitCode).toBe(1);
    expect(fail.output).toBe(`prices: cache, fetched ${new Date(fixedNow).toISOString()}, 2 models`);
    expect(warnings).toEqual(["pricing: price catalog fetch failed: status 503; using cache prices"]);
  });

  test("pricing show prints four per-million prices now and source", () => {
    const { state, proj } = setupDir({
      pricing: {
        models: { "custom/m": { input: 2, output: 6 } },
        providers: { "my-ds": "deepseek" },
      },
    });
    mkdirSync(join(state, "prices"), { recursive: true });
    writeFileSync(
      join(state, "prices", "models-dev.json"),
      JSON.stringify({ fetchedAtMs: OFFPEAK_MS, body: SAMPLE_CATALOG }),
      "utf8",
    );

    const fromCfg = runPricingShowCommand("custom/m", { knownTools: defaultCatalog().knownTools, stateDir: state, projectRoot: proj, nowMs: () => OFFPEAK_MS });
    expect(fromCfg.exitCode).toBe(0);
    expect(fromCfg.output).toBe(
      ["custom/m (config)", "input       2", "cacheRead   2", "cacheWrite  2", "output      6"].join("\n"),
    );

    const fromCatPeak = runPricingShowCommand("my-ds/deepseek-chat", { knownTools: defaultCatalog().knownTools,
      stateDir: state,
      projectRoot: proj,
      nowMs: () => PEAK_MS,
    });
    expect(fromCatPeak.exitCode).toBe(0);
    expect(fromCatPeak.output).toBe(
      ["my-ds/deepseek-chat (catalog)", "input       2", "cacheRead   0.2", "cacheWrite  3", "output      8"].join("\n"),
    );

    const missing = runPricingShowCommand("deepseek/unknown-model", { knownTools: defaultCatalog().knownTools,
      stateDir: state,
      projectRoot: proj,
      nowMs: () => OFFPEAK_MS,
    });
    expect(missing.exitCode).toBe(1);
    expect(missing.output).toBe("unknown pricing for deepseek/unknown-model");
  });

  test("runCli pricing show and pricing refresh invoke the commands", async () => {
    const { base, state, proj } = setupDir();
    const dbPath = join(base, "runs.db");
    const showRes = await runCli([
      "pricing",
      "show",
      "deepseek/deepseek-flash",
      "--state-dir",
      state,
      "--project-root",
      proj,
      "--db",
      dbPath,
    ]);
    expect(showRes.exitCode).toBe(0);
    expect(String(showRes.output)).toContain("deepseek/deepseek-flash (snapshot)");

    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async () => jsonResponse(SAMPLE_CATALOG)) as unknown as typeof fetch;
    try {
      const refRes = await runCli([
        "pricing",
        "refresh",
        "--state-dir",
        state,
        "--project-root",
        proj,
        "--db",
        dbPath,
      ]);
      expect(refRes.exitCode).toBe(0);
      expect(String(refRes.output)).toMatch(/^prices: fetched, fetched .*, 2 models$/);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
