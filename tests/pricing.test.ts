import { describe, expect, test } from "bun:test";
import { assembleResponse } from "../src/providers/assemble.ts";
import { createOpenAICompatProvider } from "../src/providers/openai-compat.ts";
import { PRICE_TABLE, priceTurn } from "../src/providers/pricing.ts";
import { DEEPSEEK, OPENCODE_GO, localProfile, type DialectProfile } from "../src/providers/profiles.ts";
import type { CompiledRequest } from "../src/providers/types.ts";
import { profileFor, resolveNamedProvider } from "../src/runtime/provider-registry.ts";

const WEEKDAY_PEAK_MS = Date.UTC(2026, 10, 19, 2, 0, 0);
const WEEKDAY_OFFPEAK_MS = Date.UTC(2026, 10, 19, 5, 0, 0);

function jsonResponse(obj: unknown): Response {
  return new Response(JSON.stringify(obj), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(chunks: unknown[]): Response {
  const bytes = new TextEncoder().encode(
    chunks.map((c) => `data: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`).join(""),
  );
  return new Response(
    new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(bytes);
        ctrl.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

describe("PRICE_TABLE and profiles", () => {
  test("PRICE_TABLE is frozen, pinned to DeepSeek, and omits opencode-go", () => {
    expect(Object.isFrozen(PRICE_TABLE)).toBe(true);
    expect(Object.isFrozen(PRICE_TABLE.deepseek)).toBe(true);
    expect(Object.isFrozen(PRICE_TABLE.deepseek?.[0])).toBe(true);
    expect(PRICE_TABLE["opencode-go"]).toBeUndefined();
    expect(PRICE_TABLE.deepseek?.map((e) => e.model)).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
    for (const entry of PRICE_TABLE.deepseek ?? []) {
      expect(entry.source).toBe("https://api-docs.deepseek.com/quick_start/pricing");
      expect(entry.date).toBe("2026-11-19");
    }
  });

  test("DEEPSEEK sets cachedInsideInput; reportsPrice is unset on built-in profiles; profileFor copies both", () => {
    expect(DEEPSEEK.cachedInsideInput).toBe(true);
    expect(DEEPSEEK.reportsPrice).toBeUndefined();
    expect(OPENCODE_GO.cachedInsideInput).toBeUndefined();
    expect(OPENCODE_GO.reportsPrice).toBeUndefined();

    const customDeepSeek = profileFor("custom-ds", { baseUrl: "http://127.0.0.1:9/v1", dialect: "deepseek" });
    expect(customDeepSeek.cachedInsideInput).toBe(true);
    expect(customDeepSeek.reportsPrice).toBeUndefined();

    const customGo = profileFor("custom-go", { baseUrl: "http://127.0.0.1:9/v1", dialect: "opencode-go" });
    expect(customGo.cachedInsideInput).toBeUndefined();
    expect(customGo.reportsPrice).toBeUndefined();
  });
});

describe("priceTurn precedence and matching", () => {
  test("precedence: listCostUsd > reportsPrice + providerCostUsd > table > null", () => {
    const reportingDeepSeek: DialectProfile = { ...DEEPSEEK, reportsPrice: true };
    const fullUsage = {
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 400,
      listCostUsd: 0.123,
      providerCostUsd: 0.456,
    };

    expect(
      priceTurn(fullUsage, { profile: reportingDeepSeek, model: "deepseek-flash", table: PRICE_TABLE, nowMs: WEEKDAY_PEAK_MS }),
    ).toBe(0.123);

    const noList = { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 400, providerCostUsd: 0.456 };
    expect(
      priceTurn(noList, { profile: reportingDeepSeek, model: "deepseek-flash", table: PRICE_TABLE, nowMs: WEEKDAY_PEAK_MS }),
    ).toBe(0.456);

    expect(
      priceTurn(noList, { profile: DEEPSEEK, model: "deepseek-flash", table: PRICE_TABLE, nowMs: WEEKDAY_PEAK_MS }),
    ).toBeCloseTo(0.0004224, 12);

    expect(
      priceTurn(
        { inputTokens: 1000, outputTokens: 200, providerCostUsd: 0 },
        { profile: OPENCODE_GO, model: "deepseek-v4.1-flash", table: PRICE_TABLE, nowMs: WEEKDAY_PEAK_MS },
      ),
    ).toBeNull();
  });

  test("exact-id and alias match, while near-miss names return null", () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0 };
    expect(priceTurn(usage, { profile: DEEPSEEK, model: "deepseek-flash", table: PRICE_TABLE, nowMs: WEEKDAY_PEAK_MS })).toBeCloseTo(0.3, 12);
    expect(priceTurn(usage, { profile: DEEPSEEK, model: "deepseek-v4-flash", table: PRICE_TABLE, nowMs: WEEKDAY_PEAK_MS })).toBeCloseTo(0.3, 12);
    expect(
      priceTurn(usage, { profile: DEEPSEEK, model: "deepseek-v4-flash-vision-exp", table: PRICE_TABLE, nowMs: WEEKDAY_PEAK_MS }),
    ).toBeCloseTo(0.3, 12);
    expect(priceTurn(usage, { profile: DEEPSEEK, model: "deepseek-v4-pro", table: PRICE_TABLE, nowMs: WEEKDAY_PEAK_MS })).toBeCloseTo(1.32, 12);

    expect(priceTurn(usage, { profile: DEEPSEEK, model: "deepseek-flash-2", table: PRICE_TABLE, nowMs: WEEKDAY_PEAK_MS })).toBeNull();
    expect(priceTurn(usage, { profile: DEEPSEEK, model: "DeepSeek-Flash", table: PRICE_TABLE, nowMs: WEEKDAY_PEAK_MS })).toBeNull();
    expect(priceTurn(usage, { profile: localProfile("http://127.0.0.1:9/v1"), model: "deepseek-flash", table: PRICE_TABLE, nowMs: WEEKDAY_PEAK_MS })).toBeNull();
  });

  test("peak vs off-peak at UTC boundary minutes and weekend", () => {
    const usage = { inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 0 };
    const peakExpected = 0.3 + 1.2;
    const offPeakExpected = 0.15 + 0.6;

    const cases: [number, number][] = [
      [Date.UTC(2026, 10, 19, 0, 59, 0), offPeakExpected],
      [Date.UTC(2026, 10, 19, 1, 0, 0), peakExpected],
      [Date.UTC(2026, 10, 19, 3, 59, 0), peakExpected],
      [Date.UTC(2026, 10, 19, 4, 0, 0), offPeakExpected],
      [Date.UTC(2026, 10, 19, 6, 0, 0), peakExpected],
      [Date.UTC(2026, 10, 19, 9, 59, 0), peakExpected],
      [Date.UTC(2026, 10, 19, 10, 0, 0), offPeakExpected],
      [Date.UTC(2026, 10, 21, 2, 0, 0), offPeakExpected],
    ];

    for (const [nowMs, expected] of cases) {
      expect(priceTurn(usage, { profile: DEEPSEEK, model: "deepseek-flash", table: PRICE_TABLE, nowMs })).toBeCloseTo(expected, 12);
    }
  });

  test("deepseek-v4-pro peak and off-peak calculation includes reasoning inside outputTokens", () => {
    const usage = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 250, reasoningTokens: 80 };
    expect(priceTurn(usage, { profile: DEEPSEEK, model: "deepseek-v4-pro", table: PRICE_TABLE, nowMs: WEEKDAY_PEAK_MS })).toBeCloseTo(
      0.001397,
      12,
    );
    expect(priceTurn(usage, { profile: DEEPSEEK, model: "deepseek-v4-pro", table: PRICE_TABLE, nowMs: WEEKDAY_OFFPEAK_MS })).toBeCloseTo(
      0.0006985,
      12,
    );
  });

  test("cachedInsideInput subtracts cacheReadTokens from inputTokens and returns null when negative", () => {
    const inside = priceTurn(
      { inputTokens: 1000, cacheReadTokens: 400, outputTokens: 200 },
      { profile: DEEPSEEK, model: "deepseek-flash", table: PRICE_TABLE, nowMs: WEEKDAY_PEAK_MS },
    );
    expect(inside).toBeCloseTo((600 * 0.3 + 400 * 0.006 + 200 * 1.2) / 1_000_000, 12);

    const negative = priceTurn(
      { inputTokens: 100, cacheReadTokens: 101, outputTokens: 50 },
      { profile: DEEPSEEK, model: "deepseek-flash", table: PRICE_TABLE, nowMs: WEEKDAY_PEAK_MS },
    );
    expect(negative).toBeNull();

    const outsideProfile: DialectProfile = { ...DEEPSEEK, cachedInsideInput: false };
    const outside = priceTurn(
      { inputTokens: 1000, cacheReadTokens: 400, outputTokens: 200 },
      { profile: outsideProfile, model: "deepseek-flash", table: PRICE_TABLE, nowMs: WEEKDAY_PEAK_MS },
    );
    expect(outside).toBeCloseTo((1000 * 0.3 + 400 * 0.006 + 200 * 1.2) / 1_000_000, 12);
  });
});

describe("provider integration", () => {
  test("mock-wire DeepSeek turn logs priceUsd matching hand computation and reads nowMs once", async () => {
    let clockReads = 0;
    const provider = createOpenAICompatProvider(DEEPSEEK, {
      apiKey: "test-key",
      prices: PRICE_TABLE,
      fetchImpl: (async () =>
        jsonResponse({
          choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_cache_hit_tokens: 400 },
        })) as unknown as typeof fetch,
      random: () => 0.5,
      nowMs: () => {
        clockReads++;
        return WEEKDAY_OFFPEAK_MS;
      },
      sleep: async () => {},
    });

    const req: CompiledRequest = { body: { model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] }, toolNames: [] };
    const resp = await assembleResponse(provider.send(req, new AbortController().signal), { toolNames: [] });
    expect(clockReads).toBe(1);
    expect(resp.usage?.priceUsd).toBeCloseTo(0.0002112, 12);
  });

  test("Go turn with list_cost uses it even when a table is present; without list_cost and with table yields null", async () => {
    const provider = createOpenAICompatProvider(OPENCODE_GO, {
      apiKey: "test-key",
      prices: PRICE_TABLE,
      fetchImpl: (async () =>
        sseResponse([
          { choices: [{ delta: { content: "ok" }, finish_reason: "stop" }] },
          {
            choices: [],
            usage: {
              prompt_tokens: 1200,
              completion_tokens: 40,
              cost: 0,
              opencode: { list_cost: 0.0042, allowance: 0.0042, billing_source: "go", tokens: { input: 200, output: 40, cache_read: 1000 } },
            },
          },
          "[DONE]",
        ])) as unknown as typeof fetch,
      random: () => 0.5,
      nowMs: () => WEEKDAY_PEAK_MS,
      sleep: async () => {},
    });

    const req: CompiledRequest = { body: { model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: true }, toolNames: [] };
    const withListCost = await assembleResponse(provider.send(req, new AbortController().signal), { toolNames: [] });
    expect(withListCost.usage?.priceUsd).toBe(0.0042);

    const noListProvider = createOpenAICompatProvider(OPENCODE_GO, {
      apiKey: "test-key",
      prices: PRICE_TABLE,
      fetchImpl: (async () =>
        jsonResponse({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1200, completion_tokens: 40, cost: 0 },
        })) as unknown as typeof fetch,
      random: () => 0.5,
      nowMs: () => WEEKDAY_PEAK_MS,
      sleep: async () => {},
    });
    const withoutListCost = await assembleResponse(noListProvider.send(req, new AbortController().signal), { toolNames: [] });
    expect(withoutListCost.usage?.priceUsd).toBeNull();
  });

  test("without prices and without list_cost, priceUsd stays absent and nowMs is not read", async () => {
    let clockReads = 0;
    const provider = createOpenAICompatProvider(DEEPSEEK, {
      apiKey: "test-key",
      fetchImpl: (async () =>
        jsonResponse({
          choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 50, completion_tokens: 10 },
        })) as unknown as typeof fetch,
      random: () => 0.5,
      nowMs: () => {
        clockReads++;
        return WEEKDAY_PEAK_MS;
      },
      sleep: async () => {},
    });
    const req: CompiledRequest = { body: { model: "deepseek-flash", messages: [] }, toolNames: [] };
    const resp = await assembleResponse(provider.send(req, new AbortController().signal), { toolNames: [] });
    expect(clockReads).toBe(0);
    expect("priceUsd" in resp.usage!).toBe(false);
  });

  test("resolveNamedProvider passes PRICE_TABLE", async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      jsonResponse({
        choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_cache_hit_tokens: 400 },
      })) as unknown as typeof fetch;
    let named: ReturnType<typeof resolveNamedProvider>;
    try {
      named = resolveNamedProvider("deepseek", { deepseek: { apiKey: "test-key" } });
    } finally {
      globalThis.fetch = prevFetch;
    }
    expect(named).not.toBeNull();
    const req: CompiledRequest = { body: { model: "deepseek-flash", messages: [] }, toolNames: [] };
    const resp = await assembleResponse(named!.provider.send(req, new AbortController().signal), { toolNames: [] });
    expect(typeof resp.usage?.priceUsd).toBe("number");
    expect(resp.usage!.priceUsd!).toBeGreaterThan(0);
  });
});
