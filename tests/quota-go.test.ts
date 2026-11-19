import { describe, expect, test } from "bun:test";
import { parseGoUsage, readGoQuota } from "../src/runtime/quota/opencode-go.ts";

const FAKE_KEY = "test-key-not-real";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("parseGoUsage", () => {
  test("parses full usage in rolling, weekly, monthly order and ignores unknown windows", () => {
    const windows = parseGoUsage({
      usage: {
        monthly: { status: "ok", percent: 42, resetsAt: "2026-12-01T00:00:00Z" },
        unknown: { status: "ok", percent: 99, resetsAt: "2026-12-01T00:00:00Z" },
        rolling: { status: "ok", percent: 12.5, resetsAt: "2026-11-19T15:00:00Z" },
        weekly: { status: "ok", percent: 30, resetsAt: "2026-11-24T00:00:00Z" },
      },
    });
    expect(windows).toEqual([
      { id: "rolling", percent: 12.5, resetsAt: "2026-11-19T15:00:00Z", limited: false, confidence: "reported" },
      { id: "weekly", percent: 30, resetsAt: "2026-11-24T00:00:00Z", limited: false, confidence: "reported" },
      { id: "monthly", percent: 42, resetsAt: "2026-12-01T00:00:00Z", limited: false, confidence: "reported" },
    ]);
  });

  test("marks rate-limited window even below 100 percent", () => {
    const windows = parseGoUsage({
      usage: {
        rolling: { status: "rate-limited", percent: 85, resetsAt: "2026-11-19T15:00:00Z" },
      },
    });
    expect(windows).toEqual([
      { id: "rolling", percent: 85, resetsAt: "2026-11-19T15:00:00Z", limited: true, confidence: "reported" },
    ]);
  });

  test("clamps percent over 100 and marks limited, clamps negative percent to 0", () => {
    const windows = parseGoUsage({
      usage: {
        rolling: { status: "ok", percent: 137, resetsAt: "2026-11-19T15:00:00Z" },
        weekly: { status: "ok", percent: -5, resetsAt: "2026-11-24T00:00:00Z" },
      },
    });
    expect(windows).toEqual([
      { id: "rolling", percent: 100, resetsAt: "2026-11-19T15:00:00Z", limited: true, confidence: "reported" },
      { id: "weekly", percent: 0, resetsAt: "2026-11-24T00:00:00Z", limited: false, confidence: "reported" },
    ]);
  });

  test("skips missing windows", () => {
    const windows = parseGoUsage({
      usage: {
        rolling: { status: "ok", percent: 10, resetsAt: "2026-11-19T15:00:00Z" },
        monthly: { status: "ok", percent: 55, resetsAt: "2026-12-01T00:00:00Z" },
      },
    });
    expect(windows).toEqual([
      { id: "rolling", percent: 10, resetsAt: "2026-11-19T15:00:00Z", limited: false, confidence: "reported" },
      { id: "monthly", percent: 55, resetsAt: "2026-12-01T00:00:00Z", limited: false, confidence: "reported" },
    ]);
  });

  test("drops windows with non-numeric or non-finite percent, returns null when all dropped", () => {
    expect(
      parseGoUsage({
        usage: {
          rolling: { status: "ok", percent: "20", resetsAt: "2026-11-19T15:00:00Z" },
          weekly: { status: "ok", percent: 40, resetsAt: "2026-11-24T00:00:00Z" },
        },
      }),
    ).toEqual([
      { id: "weekly", percent: 40, resetsAt: "2026-11-24T00:00:00Z", limited: false, confidence: "reported" },
    ]);

    expect(
      parseGoUsage({
        usage: {
          rolling: { status: "ok", percent: "bad", resetsAt: "2026-11-19T15:00:00Z" },
          weekly: { status: "ok", percent: Number.NaN, resetsAt: "2026-11-24T00:00:00Z" },
        },
      }),
    ).toBeNull();
  });

  test("turns bad resetsAt into null", () => {
    const windows = parseGoUsage({
      usage: {
        rolling: { status: "ok", percent: 15, resetsAt: "not-an-iso-date" },
        weekly: { status: "ok", percent: 25, resetsAt: 12345 },
      },
    });
    expect(windows).toEqual([
      { id: "rolling", percent: 15, resetsAt: null, limited: false, confidence: "reported" },
      { id: "weekly", percent: 25, resetsAt: null, limited: false, confidence: "reported" },
    ]);
  });

  test("returns null when usage is not an object", () => {
    expect(parseGoUsage(null)).toBeNull();
    expect(parseGoUsage({})).toBeNull();
    expect(parseGoUsage({ usage: null })).toBeNull();
    expect(parseGoUsage({ usage: [] })).toBeNull();
  });
});

describe("readGoQuota", () => {
  test("reads full 200 response and omits org header when not provided", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(input);
      seenInit = init;
      return jsonResponse({
        usage: {
          rolling: { status: "ok", percent: 20, resetsAt: "2026-11-19T15:00:00Z" },
          weekly: { status: "ok", percent: 50, resetsAt: "2026-11-24T00:00:00Z" },
          monthly: { status: "ok", percent: 70, resetsAt: "2026-12-01T00:00:00Z" },
        },
      });
    }) as unknown as typeof fetch;

    const result = await readGoQuota({
      fetch: fakeFetch,
      apiKey: FAKE_KEY,
      nowMs: () => 1700000000000,
    });

    expect(seenUrl).toBe("https://opencode.ai/zen/go/v1/usage");
    expect(seenInit?.method).toBe("GET");
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(Object.hasOwn(headers, "x-opencode-org-id")).toBe(false);
    expect(result).toEqual({
      source: "opencode-go",
      fetchedAtMs: 1700000000000,
      windows: [
        { id: "rolling", percent: 20, resetsAt: "2026-11-19T15:00:00Z", limited: false, confidence: "reported" },
        { id: "weekly", percent: 50, resetsAt: "2026-11-24T00:00:00Z", limited: false, confidence: "reported" },
        { id: "monthly", percent: 70, resetsAt: "2026-12-01T00:00:00Z", limited: false, confidence: "reported" },
      ],
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
  });

  test("sends x-opencode-org-id only when orgId is given", async () => {
    let seenHeaders: Record<string, string> | undefined;
    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      seenHeaders = init?.headers as Record<string, string>;
      return jsonResponse({
        usage: { rolling: { status: "ok", percent: 5, resetsAt: "2026-11-19T15:00:00Z" } },
      });
    }) as unknown as typeof fetch;

    await readGoQuota({
      fetch: fakeFetch,
      apiKey: FAKE_KEY,
      orgId: "org_123",
      nowMs: () => 100,
    });

    expect(seenHeaders?.["x-opencode-org-id"]).toBe("org_123");
  });

  test("maps 401, 403, and 500 statuses without leaking apiKey", async () => {
    for (const [status, expectedError] of [
      [401, { kind: "auth" }],
      [403, { kind: "no_plan" }],
      [500, { kind: "http", status: 500 }],
    ] as const) {
      const fakeFetch = (async () => new Response(FAKE_KEY, { status })) as unknown as typeof fetch;
      const result = await readGoQuota({
        fetch: fakeFetch,
        apiKey: FAKE_KEY,
        nowMs: () => 500,
      });
      expect(result).toEqual({
        source: "opencode-go",
        fetchedAtMs: 500,
        error: expectedError,
      });
      expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
    }
  });

  test("maps bad JSON and empty/unparseable usage to malformed without leaking apiKey", async () => {
    const badJsonFetch = (async () => new Response(`{bad ${FAKE_KEY}`, { status: 200 })) as unknown as typeof fetch;
    const r1 = await readGoQuota({ fetch: badJsonFetch, apiKey: FAKE_KEY, nowMs: () => 10 });
    expect(r1).toEqual({ source: "opencode-go", fetchedAtMs: 10, error: { kind: "malformed" } });
    expect(JSON.stringify(r1)).not.toContain(FAKE_KEY);

    const allDroppedFetch = (async () =>
      jsonResponse({ usage: { rolling: { status: "ok", percent: "nope" } } })) as unknown as typeof fetch;
    const r2 = await readGoQuota({ fetch: allDroppedFetch, apiKey: FAKE_KEY, nowMs: () => 20 });
    expect(r2).toEqual({ source: "opencode-go", fetchedAtMs: 20, error: { kind: "malformed" } });
    expect(JSON.stringify(r2)).not.toContain(FAKE_KEY);
  });

  test("maps thrown fetch to network without leaking apiKey", async () => {
    const fakeFetch = (async () => {
      throw new Error(`boom ${FAKE_KEY}`);
    }) as unknown as typeof fetch;

    const result = await readGoQuota({
      fetch: fakeFetch,
      apiKey: FAKE_KEY,
      nowMs: () => 300,
    });
    expect(result).toEqual({
      source: "opencode-go",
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

    const result = await readGoQuota({
      fetch: fakeFetch,
      apiKey: FAKE_KEY,
      nowMs: () => 400,
      timeoutMs: 10,
    });
    expect(result).toEqual({
      source: "opencode-go",
      fetchedAtMs: 400,
      error: { kind: "timeout" },
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_KEY);
  });
});
