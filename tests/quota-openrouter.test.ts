import { describe, expect, test } from "bun:test";
import {
  parseOpenRouterCredits,
  parseOpenRouterKey,
  readOpenRouterQuota,
} from "../src/runtime/quota/openrouter.ts";

const FAKE_KEY = "test-key-not-real";
const KEY_URL = "https://openrouter.ai/api/v1/key";
const CREDITS_URL = "https://openrouter.ai/api/v1/credits";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeRouteFetch(
  routes: Record<string, (init?: RequestInit) => Response | Promise<Response>>,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const handler = routes[url];
    if (!handler) {
      throw new Error(`Unexpected URL: ${url}`);
    }
    return handler(init);
  }) as unknown as typeof fetch;
}

describe("parseOpenRouterKey", () => {
  test("computes percent from limit_remaining and ignores rate_limit", () => {
    const parsed = parseOpenRouterKey({
      data: {
        limit: 20,
        limit_remaining: 5,
        usage: 99,
        limit_reset: "monthly",
        rate_limit: { requests: 10, interval: "10s" },
      },
    });
    expect(parsed).toEqual({
      ok: true,
      window: {
        id: "key-limit",
        percent: 75,
        resetsAt: null,
        limited: false,
        confidence: "reported",
      },
    });
  });

  test("falls back to usage when limit_remaining is null", () => {
    const parsed = parseOpenRouterKey({
      data: {
        limit: 50,
        limit_remaining: null,
        usage: 12.5,
        limit_reset: null,
      },
    });
    expect(parsed).toEqual({
      ok: true,
      window: {
        id: "key-limit",
        percent: 25,
        resetsAt: null,
        limited: false,
        confidence: "reported",
      },
    });
  });

  test("returns null window for uncapped key", () => {
    expect(
      parseOpenRouterKey({
        data: { limit: null, limit_remaining: null, usage: 4.2, limit_reset: null },
      }),
    ).toEqual({ ok: true, window: null });
  });

  test("clamps over 100% and marks limited", () => {
    const fromRemaining = parseOpenRouterKey({
      data: { limit: 10, limit_remaining: -3, usage: 13, limit_reset: null },
    });
    expect(fromRemaining).toEqual({
      ok: true,
      window: {
        id: "key-limit",
        percent: 100,
        resetsAt: null,
        limited: true,
        confidence: "reported",
      },
    });

    const fromUsage = parseOpenRouterKey({
      data: { limit: 10, limit_remaining: null, usage: 15, limit_reset: null },
    });
    expect(fromUsage).toEqual({
      ok: true,
      window: {
        id: "key-limit",
        percent: 100,
        resetsAt: null,
        limited: true,
        confidence: "reported",
      },
    });

    const belowZero = parseOpenRouterKey({
      data: { limit: 10, limit_remaining: 12, usage: 0, limit_reset: null },
    });
    expect(belowZero).toEqual({
      ok: true,
      window: {
        id: "key-limit",
        percent: 0,
        resetsAt: null,
        limited: false,
        confidence: "reported",
      },
    });
  });

  test("rejects malformed key bodies", () => {
    expect(parseOpenRouterKey(null)).toEqual({ ok: false });
    expect(parseOpenRouterKey({})).toEqual({ ok: false });
    expect(parseOpenRouterKey({ data: {} })).toEqual({ ok: false });
    expect(parseOpenRouterKey({ data: { limit: "10", usage: 1 } })).toEqual({ ok: false });
    expect(parseOpenRouterKey({ data: { limit: 10, limit_remaining: null } })).toEqual({ ok: false });
  });
});

describe("parseOpenRouterCredits", () => {
  test("parses positive and zero/negative balances", () => {
    expect(
      parseOpenRouterCredits({
        data: { total_credits: 25, total_usage: 10.5 },
      }),
    ).toEqual({ currency: "USD", amount: 14.5, available: true });

    expect(
      parseOpenRouterCredits({
        data: { total_credits: 10, total_usage: 10 },
      }),
    ).toEqual({ currency: "USD", amount: 0, available: false });

    expect(
      parseOpenRouterCredits({
        data: { total_credits: 10, total_usage: 12 },
      }),
    ).toEqual({ currency: "USD", amount: -2, available: false });
  });

  test("rejects malformed credits bodies", () => {
    expect(parseOpenRouterCredits(null)).toBeNull();
    expect(parseOpenRouterCredits({ data: {} })).toBeNull();
    expect(parseOpenRouterCredits({ data: { total_credits: "10", total_usage: 0 } })).toBeNull();
  });
});

describe("readOpenRouterQuota", () => {
  test("reads capped key with limit_remaining and credits in parallel without leaking key", async () => {
    const seenAuthHeaders: string[] = [];
    const seenMethods: string[] = [];
    let activeRequests = 0;
    let maxConcurrentRequests = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = 0;

    const fakeFetch = makeRouteFetch({
      [KEY_URL]: async (init) => {
        seenMethods.push(init?.method ?? "");
        seenAuthHeaders.push((init?.headers as Record<string, string>)?.Authorization ?? "");
        activeRequests += 1;
        maxConcurrentRequests = Math.max(maxConcurrentRequests, activeRequests);
        started += 1;
        if (started === 2) release();
        await gate;
        activeRequests -= 1;
        return jsonResponse({
          data: {
            limit: 100,
            limit_remaining: 40,
            usage: 60,
            limit_reset: "daily",
            rate_limit: { requests: 20, interval: "10s" },
          },
        });
      },
      [CREDITS_URL]: async (init) => {
        seenMethods.push(init?.method ?? "");
        seenAuthHeaders.push((init?.headers as Record<string, string>)?.Authorization ?? "");
        activeRequests += 1;
        maxConcurrentRequests = Math.max(maxConcurrentRequests, activeRequests);
        started += 1;
        if (started === 2) release();
        await gate;
        activeRequests -= 1;
        return jsonResponse({
          data: { total_credits: 50, total_usage: 12.25 },
        });
      },
    });

    const result = await readOpenRouterQuota({
      fetch: fakeFetch,
      apiKey: FAKE_KEY,
      nowMs: () => 1700000000000,
    });

    expect(maxConcurrentRequests).toBe(2);
    expect(seenMethods).toEqual(["GET", "GET"]);
    expect(seenAuthHeaders).toEqual([`Bearer ${FAKE_KEY}`, `Bearer ${FAKE_KEY}`]);
    expect(result).toEqual({
      source: "openrouter",
      fetchedAtMs: 1700000000000,
      windows: [
        {
          id: "key-limit",
          percent: 60,
          resetsAt: null,
          limited: false,
          confidence: "reported",
        },
      ],
      balances: [{ currency: "USD", amount: 37.75, available: true }],
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
  });

  test("reads capped key with only usage and uncapped key with credits ok", async () => {
    const usageOnlyFetch = makeRouteFetch({
      [KEY_URL]: () =>
        jsonResponse({ data: { limit: 40, limit_remaining: null, usage: 30, limit_reset: null } }),
      [CREDITS_URL]: () => jsonResponse({ data: { total_credits: 10, total_usage: 2 } }),
    });
    const r1 = await readOpenRouterQuota({ fetch: usageOnlyFetch, apiKey: FAKE_KEY, nowMs: () => 100 });
    expect(r1).toEqual({
      source: "openrouter",
      fetchedAtMs: 100,
      windows: [{ id: "key-limit", percent: 75, resetsAt: null, limited: false, confidence: "reported" }],
      balances: [{ currency: "USD", amount: 8, available: true }],
    });
    expect(JSON.stringify(r1)).not.toContain(FAKE_KEY);

    const uncappedFetch = makeRouteFetch({
      [KEY_URL]: () =>
        jsonResponse({ data: { limit: null, limit_remaining: null, usage: 5, limit_reset: null } }),
      [CREDITS_URL]: () => jsonResponse({ data: { total_credits: 10, total_usage: 10 } }),
    });
    const r2 = await readOpenRouterQuota({ fetch: uncappedFetch, apiKey: FAKE_KEY, nowMs: () => 200 });
    expect(r2).toEqual({
      source: "openrouter",
      fetchedAtMs: 200,
      windows: [],
      balances: [{ currency: "USD", amount: 0, available: false }],
    });
    expect(JSON.stringify(r2)).not.toContain(FAKE_KEY);
  });

  test("clamps over 100% and sets limited", async () => {
    const fakeFetch = makeRouteFetch({
      [KEY_URL]: () =>
        jsonResponse({ data: { limit: 10, limit_remaining: -5, usage: 15, limit_reset: null } }),
      [CREDITS_URL]: () => new Response(FAKE_KEY, { status: 403 }),
    });

    const result = await readOpenRouterQuota({ fetch: fakeFetch, apiKey: FAKE_KEY, nowMs: () => 300 });
    expect(result).toEqual({
      source: "openrouter",
      fetchedAtMs: 300,
      windows: [{ id: "key-limit", percent: 100, resetsAt: null, limited: true, confidence: "reported" }],
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
  });

  test("returns key window when credits returns 403", async () => {
    const cappedFetch = makeRouteFetch({
      [KEY_URL]: () =>
        jsonResponse({ data: { limit: 25, limit_remaining: 5, usage: 20, limit_reset: null } }),
      [CREDITS_URL]: () => new Response(`forbidden ${FAKE_KEY}`, { status: 403 }),
    });
    const r1 = await readOpenRouterQuota({ fetch: cappedFetch, apiKey: FAKE_KEY, nowMs: () => 400 });
    expect(r1).toEqual({
      source: "openrouter",
      fetchedAtMs: 400,
      windows: [{ id: "key-limit", percent: 80, resetsAt: null, limited: false, confidence: "reported" }],
    });
    expect(JSON.stringify(r1)).not.toContain(FAKE_KEY);

    const uncappedFetch = makeRouteFetch({
      [KEY_URL]: () =>
        jsonResponse({ data: { limit: null, limit_remaining: null, usage: 1, limit_reset: null } }),
      [CREDITS_URL]: () => new Response(`forbidden ${FAKE_KEY}`, { status: 403 }),
    });
    const r2 = await readOpenRouterQuota({ fetch: uncappedFetch, apiKey: FAKE_KEY, nowMs: () => 401 });
    expect(r2).toEqual({
      source: "openrouter",
      fetchedAtMs: 401,
      windows: [],
    });
    expect(JSON.stringify(r2)).not.toContain(FAKE_KEY);
  });

  test("returns credits balance when key fails with 500", async () => {
    const fakeFetch = makeRouteFetch({
      [KEY_URL]: () => new Response(`server error ${FAKE_KEY}`, { status: 500 }),
      [CREDITS_URL]: () => jsonResponse({ data: { total_credits: 100, total_usage: 40 } }),
    });

    const result = await readOpenRouterQuota({ fetch: fakeFetch, apiKey: FAKE_KEY, nowMs: () => 500 });
    expect(result).toEqual({
      source: "openrouter",
      fetchedAtMs: 500,
      windows: [],
      balances: [{ currency: "USD", amount: 60, available: true }],
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
  });

  test("when both fail, returns key error mapped like Go without leaking key", async () => {
    const authFetch = makeRouteFetch({
      [KEY_URL]: () => new Response(FAKE_KEY, { status: 401 }),
      [CREDITS_URL]: () => new Response(FAKE_KEY, { status: 500 }),
    });
    const rAuth = await readOpenRouterQuota({ fetch: authFetch, apiKey: FAKE_KEY, nowMs: () => 600 });
    expect(rAuth).toEqual({ source: "openrouter", fetchedAtMs: 600, error: { kind: "auth" } });
    expect(JSON.stringify(rAuth)).not.toContain(FAKE_KEY);

    const httpFetch = makeRouteFetch({
      [KEY_URL]: () => new Response(FAKE_KEY, { status: 502 }),
      [CREDITS_URL]: () => new Response(FAKE_KEY, { status: 403 }),
    });
    const rHttp = await readOpenRouterQuota({ fetch: httpFetch, apiKey: FAKE_KEY, nowMs: () => 601 });
    expect(rHttp).toEqual({ source: "openrouter", fetchedAtMs: 601, error: { kind: "http", status: 502 } });
    expect(JSON.stringify(rHttp)).not.toContain(FAKE_KEY);

    const netFetch = makeRouteFetch({
      [KEY_URL]: () => {
        throw new Error(`network fail ${FAKE_KEY}`);
      },
      [CREDITS_URL]: () => new Response(FAKE_KEY, { status: 403 }),
    });
    const rNet = await readOpenRouterQuota({ fetch: netFetch, apiKey: FAKE_KEY, nowMs: () => 602 });
    expect(rNet).toEqual({ source: "openrouter", fetchedAtMs: 602, error: { kind: "network" } });
    expect(JSON.stringify(rNet)).not.toContain(FAKE_KEY);

    const timeoutFetch = makeRouteFetch({
      [KEY_URL]: (init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("missing signal"));
            return;
          }
          if (signal.aborted) {
            reject(new Error(`aborted ${FAKE_KEY}`));
            return;
          }
          signal.addEventListener("abort", () => reject(new Error(`aborted ${FAKE_KEY}`)), { once: true });
        }),
      [CREDITS_URL]: () => new Response(FAKE_KEY, { status: 503 }),
    });
    const rTimeout = await readOpenRouterQuota({
      fetch: timeoutFetch,
      apiKey: FAKE_KEY,
      nowMs: () => 603,
      timeoutMs: 10,
    });
    expect(rTimeout).toEqual({ source: "openrouter", fetchedAtMs: 603, error: { kind: "timeout" } });
    expect(JSON.stringify(rTimeout)).not.toContain(FAKE_KEY);
  });

  test("handles malformed bodies without leaking key", async () => {
    const noCapBadCreditsFetch = makeRouteFetch({
      [KEY_URL]: () =>
        jsonResponse({ data: { limit: null, limit_remaining: null, usage: 0, extra: FAKE_KEY } }),
      [CREDITS_URL]: () => jsonResponse({ data: { total_credits: "bad", extra: FAKE_KEY } }),
    });
    const r1 = await readOpenRouterQuota({ fetch: noCapBadCreditsFetch, apiKey: FAKE_KEY, nowMs: () => 700 });
    expect(r1).toEqual({ source: "openrouter", fetchedAtMs: 700, error: { kind: "malformed" } });
    expect(JSON.stringify(r1)).not.toContain(FAKE_KEY);

    const bothBadJsonFetch = makeRouteFetch({
      [KEY_URL]: () => new Response(`{bad ${FAKE_KEY}`, { status: 200 }),
      [CREDITS_URL]: () => new Response(`{bad ${FAKE_KEY}`, { status: 200 }),
    });
    const r2 = await readOpenRouterQuota({ fetch: bothBadJsonFetch, apiKey: FAKE_KEY, nowMs: () => 701 });
    expect(r2).toEqual({ source: "openrouter", fetchedAtMs: 701, error: { kind: "malformed" } });
    expect(JSON.stringify(r2)).not.toContain(FAKE_KEY);

    const badKeyGoodCreditsFetch = makeRouteFetch({
      [KEY_URL]: () => jsonResponse({ bad: FAKE_KEY }),
      [CREDITS_URL]: () => jsonResponse({ data: { total_credits: 12, total_usage: 3 } }),
    });
    const r3 = await readOpenRouterQuota({ fetch: badKeyGoodCreditsFetch, apiKey: FAKE_KEY, nowMs: () => 702 });
    expect(r3).toEqual({
      source: "openrouter",
      fetchedAtMs: 702,
      windows: [],
      balances: [{ currency: "USD", amount: 9, available: true }],
    });
    expect(JSON.stringify(r3)).not.toContain(FAKE_KEY);

    const cappedKeyBadCreditsFetch = makeRouteFetch({
      [KEY_URL]: () => jsonResponse({ data: { limit: 10, limit_remaining: 5, usage: 5 } }),
      [CREDITS_URL]: () => new Response(`{bad ${FAKE_KEY}`, { status: 200 }),
    });
    const r4 = await readOpenRouterQuota({
      fetch: cappedKeyBadCreditsFetch,
      apiKey: FAKE_KEY,
      nowMs: () => 703,
    });
    expect(r4).toEqual({
      source: "openrouter",
      fetchedAtMs: 703,
      windows: [{ id: "key-limit", percent: 50, resetsAt: null, limited: false, confidence: "reported" }],
    });
    expect(JSON.stringify(r4)).not.toContain(FAKE_KEY);
  });
});
