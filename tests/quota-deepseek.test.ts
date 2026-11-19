import { describe, expect, test } from "bun:test";
import { parseDeepSeekBalance, readDeepSeekBalance } from "../src/runtime/quota/deepseek.ts";

const FAKE_KEY = "test-key-not-real";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("parseDeepSeekBalance", () => {
  test("parses USD and CNY entries from decimal strings", () => {
    const balances = parseDeepSeekBalance({
      is_available: true,
      balance_infos: [
        { currency: "CNY", total_balance: "123.45", granted_balance: "100.00", topped_up_balance: "23.45" },
        { currency: "USD", total_balance: "6.78", granted_balance: "0.00", topped_up_balance: "6.78" },
      ],
    });
    expect(balances).toEqual([
      { currency: "CNY", amount: 123.45, available: true },
      { currency: "USD", amount: 6.78, available: true },
    ]);
  });

  test("drops entries with non-numeric or non-finite total_balance", () => {
    const balances = parseDeepSeekBalance({
      is_available: true,
      balance_infos: [
        { currency: "CNY", total_balance: "not-a-number" },
        { currency: "EUR", total_balance: "Infinity" },
        { currency: "GBP", total_balance: "" },
        { currency: "USD", total_balance: "12.50" },
      ],
    });
    expect(balances).toEqual([{ currency: "USD", amount: 12.5, available: true }]);
    expect(parseDeepSeekBalance({ is_available: true, balance_infos: [{ currency: "USD", total_balance: "x" }] })).toBeNull();
  });

  test("propagates is_available: false to entries", () => {
    const balances = parseDeepSeekBalance({
      is_available: false,
      balance_infos: [{ currency: "USD", total_balance: "0.00" }],
    });
    expect(balances).toEqual([{ currency: "USD", amount: 0, available: false }]);
  });

  test("returns unknown zero balance when balance_infos is empty and is_available is false", () => {
    const balances = parseDeepSeekBalance({
      is_available: false,
      balance_infos: [],
    });
    expect(balances).toEqual([{ currency: "unknown", amount: 0, available: false }]);
  });

  test("returns null when body or is_available or balance_infos is invalid", () => {
    expect(parseDeepSeekBalance(null)).toBeNull();
    expect(parseDeepSeekBalance({})).toBeNull();
    expect(parseDeepSeekBalance({ is_available: "true", balance_infos: [] })).toBeNull();
    expect(parseDeepSeekBalance({ is_available: true, balance_infos: null })).toBeNull();
  });
});

describe("readDeepSeekBalance", () => {
  test("requests DeepSeek balance endpoint with expected headers and returns reading without leaking key", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(input);
      seenInit = init;
      return jsonResponse({
        is_available: true,
        balance_infos: [
          { currency: "CNY", total_balance: "50.25", granted_balance: "50.25", topped_up_balance: "0.00" },
          { currency: "USD", total_balance: "10.50", granted_balance: "0.00", topped_up_balance: "10.50" },
        ],
      });
    }) as unknown as typeof fetch;

    const result = await readDeepSeekBalance({
      fetch: fakeFetch,
      apiKey: FAKE_KEY,
      nowMs: () => 1700000000000,
    });

    expect(seenUrl).toBe("https://api.deepseek.com/user/balance");
    expect(seenInit?.method).toBe("GET");
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(headers.Accept).toBe("application/json");
    expect(result).toEqual({
      source: "deepseek",
      fetchedAtMs: 1700000000000,
      windows: [],
      balances: [
        { currency: "CNY", amount: 50.25, available: true },
        { currency: "USD", amount: 10.5, available: true },
      ],
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
  });

  test("handles empty balance_infos with is_available: false", async () => {
    const fakeFetch = (async () =>
      jsonResponse({
        is_available: false,
        balance_infos: [],
      })) as unknown as typeof fetch;

    const result = await readDeepSeekBalance({
      fetch: fakeFetch,
      apiKey: FAKE_KEY,
      nowMs: () => 100,
    });

    expect(result).toEqual({
      source: "deepseek",
      fetchedAtMs: 100,
      windows: [],
      balances: [{ currency: "unknown", amount: 0, available: false }],
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
  });

  test("maps 401, 403, and 500 statuses without leaking apiKey", async () => {
    for (const [status, expectedError] of [
      [401, { kind: "auth" }],
      [403, { kind: "http", status: 403 }],
      [500, { kind: "http", status: 500 }],
    ] as const) {
      const fakeFetch = (async () => new Response(FAKE_KEY, { status })) as unknown as typeof fetch;
      const result = await readDeepSeekBalance({
        fetch: fakeFetch,
        apiKey: FAKE_KEY,
        nowMs: () => 500,
      });
      expect(result).toEqual({
        source: "deepseek",
        fetchedAtMs: 500,
        error: expectedError,
      });
      expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
    }
  });

  test("maps malformed JSON and non-boolean is_available to malformed without leaking apiKey", async () => {
    const badJsonFetch = (async () => new Response(`{bad ${FAKE_KEY}`, { status: 200 })) as unknown as typeof fetch;
    const r1 = await readDeepSeekBalance({ fetch: badJsonFetch, apiKey: FAKE_KEY, nowMs: () => 10 });
    expect(r1).toEqual({ source: "deepseek", fetchedAtMs: 10, error: { kind: "malformed" } });
    expect(JSON.stringify(r1)).not.toContain(FAKE_KEY);

    const badBodyFetch = (async () =>
      jsonResponse({ is_available: "yes", balance_infos: [], extra: FAKE_KEY })) as unknown as typeof fetch;
    const r2 = await readDeepSeekBalance({ fetch: badBodyFetch, apiKey: FAKE_KEY, nowMs: () => 20 });
    expect(r2).toEqual({ source: "deepseek", fetchedAtMs: 20, error: { kind: "malformed" } });
    expect(JSON.stringify(r2)).not.toContain(FAKE_KEY);
  });

  test("maps thrown fetch to network without leaking apiKey", async () => {
    const fakeFetch = (async () => {
      throw new Error(`boom ${FAKE_KEY}`);
    }) as unknown as typeof fetch;

    const result = await readDeepSeekBalance({
      fetch: fakeFetch,
      apiKey: FAKE_KEY,
      nowMs: () => 300,
    });
    expect(result).toEqual({
      source: "deepseek",
      fetchedAtMs: 300,
      error: { kind: "network" },
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
  });

  test("maps abort from timeout to timeout without leaking apiKey", async () => {
    const fakeFetch = ((_input: string | URL | Request, init?: RequestInit) =>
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
        signal.addEventListener(
          "abort",
          () => {
            reject(new Error(`aborted ${FAKE_KEY}`));
          },
          { once: true },
        );
      })) as unknown as typeof fetch;

    const result = await readDeepSeekBalance({
      fetch: fakeFetch,
      apiKey: FAKE_KEY,
      nowMs: () => 400,
      timeoutMs: 10,
    });
    expect(result).toEqual({
      source: "deepseek",
      fetchedAtMs: 400,
      error: { kind: "timeout" },
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
  });
});
