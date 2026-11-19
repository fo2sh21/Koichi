import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parseCodexQuota, readCodexQuota } from "../src/runtime/quota/codex.ts";
import { DISPLAY_QUOTA_SOURCES, enabledDisplaySources } from "../src/runtime/quota/registry.ts";

const FAKE_HOME = "/virtual-test-root/codex-user";
const DEFAULT_AUTH_PATH = join(FAKE_HOME, ".codex", "auth.json");
const FAKE_TOKEN = "codex-access-fixture-001";
const FAKE_ACCOUNT = "codex-acct-fixture-001";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("parseCodexQuota", () => {
  test("parses primary and secondary windows with ISO resetsAt and limited flags", () => {
    const windows = parseCodexQuota({
      rate_limit: {
        limit_reached: false,
        primary_window: {
          used_percent: 42,
          limit_window_seconds: 18000,
          reset_after_seconds: 3600,
          reset_at: 1763550000,
        },
        secondary_window: {
          used_percent: 100,
          limit_window_seconds: 604800,
          reset_after_seconds: 86400,
          reset_at: 1763900000,
        },
      },
    });

    expect(windows).toEqual([
      {
        id: "primary",
        percent: 42,
        resetsAt: new Date(1763550000 * 1000).toISOString(),
        limited: false,
        confidence: "reported",
      },
      {
        id: "secondary",
        percent: 100,
        resetsAt: new Date(1763900000 * 1000).toISOString(),
        limited: true,
        confidence: "reported",
      },
    ]);
  });

  test("marks windows limited when limit_reached is true and clamps used_percent to 0..100", () => {
    const windows = parseCodexQuota({
      rate_limit: {
        limit_reached: true,
        primary_window: {
          used_percent: -15,
          reset_at: 0,
        },
        secondary_window: {
          used_percent: 135,
          reset_at: "not-a-number",
        },
      },
    });

    expect(windows).toEqual([
      {
        id: "primary",
        percent: 0,
        resetsAt: "1970-01-01T00:00:00.000Z",
        limited: true,
        confidence: "reported",
      },
      {
        id: "secondary",
        percent: 100,
        resetsAt: null,
        limited: true,
        confidence: "reported",
      },
    ]);
  });

  test("skips null or missing windows and returns null when none are valid", () => {
    expect(
      parseCodexQuota({
        rate_limit: {
          primary_window: null,
          secondary_window: { used_percent: 15, reset_at: null },
        },
      }),
    ).toEqual([
      {
        id: "secondary",
        percent: 15,
        resetsAt: null,
        limited: false,
        confidence: "reported",
      },
    ]);

    expect(parseCodexQuota({ rate_limit: { primary_window: null, secondary_window: null } })).toBeNull();
    expect(parseCodexQuota({ rate_limit: { primary_window: { used_percent: Number.NaN } } })).toBeNull();
    expect(parseCodexQuota({ rate_limit: {} })).toBeNull();
    expect(parseCodexQuota({})).toBeNull();
    expect(parseCodexQuota(null)).toBeNull();
  });
});

describe("readCodexQuota", () => {
  test("reads default auth.json, sends Bearer and ChatGPT-Account-Id, and never leaks credentials", async () => {
    let readPath = "";
    let seenUrl = "";
    let seenInit: RequestInit | undefined;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(input);
      seenInit = init;
      return jsonResponse({
        rate_limit: {
          limit_reached: false,
          primary_window: { used_percent: 25, reset_at: 1763550000 },
          secondary_window: { used_percent: 50, reset_at: 1763900000 },
        },
      });
    }) as unknown as typeof fetch;

    const logs: string[] = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    let result;
    try {
      result = await readCodexQuota({
        homeDir: () => FAKE_HOME,
        env: {},
        readFile: (path) => {
          readPath = path;
          if (path !== DEFAULT_AUTH_PATH) throw new Error(`unexpected path: ${path}`);
          return JSON.stringify({
            tokens: {
              access_token: FAKE_TOKEN,
              account_id: FAKE_ACCOUNT,
            },
          });
        },
        fetch: fakeFetch,
        nowMs: () => 1700000000000,
      });
    } finally {
      console.log = origLog;
      console.error = origError;
    }

    expect(readPath).toBe(DEFAULT_AUTH_PATH);
    expect(seenUrl).toBe("https://chatgpt.com/backend-api/wham/usage");
    expect(seenInit?.method).toBe("GET");
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(headers["ChatGPT-Account-Id"]).toBe(FAKE_ACCOUNT);

    expect(result).toEqual({
      source: "codex",
      fetchedAtMs: 1700000000000,
      windows: [
        {
          id: "primary",
          percent: 25,
          resetsAt: new Date(1763550000 * 1000).toISOString(),
          limited: false,
          confidence: "reported",
        },
        {
          id: "secondary",
          percent: 50,
          resetsAt: new Date(1763900000 * 1000).toISOString(),
          limited: false,
          confidence: "reported",
        },
      ],
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(FAKE_TOKEN);
    expect(serialized).not.toContain(FAKE_ACCOUNT);
    expect(logs).toEqual([]);
  });

  test("uses CODEX_HOME/auth.json when set and omits ChatGPT-Account-Id when account_id is missing or empty", async () => {
    const codexHome = "/virtual-test-root/custom-codex";
    const expectedPath = join(codexHome, "auth.json");

    for (const accountId of [undefined, "", null]) {
      let readPath = "";
      let seenHeaders: Record<string, string> = {};
      const result = await readCodexQuota({
        homeDir: () => FAKE_HOME,
        env: { CODEX_HOME: codexHome },
        readFile: (path) => {
          readPath = path;
          return JSON.stringify({
            tokens: {
              access_token: FAKE_TOKEN,
              ...(accountId !== undefined ? { account_id: accountId } : {}),
            },
          });
        },
        fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
          seenHeaders = init?.headers as Record<string, string>;
          return jsonResponse({
            rate_limit: {
              primary_window: { used_percent: 10, reset_at: 1763550000 },
            },
          });
        }) as unknown as typeof fetch,
        nowMs: () => 200,
      });

      expect(readPath).toBe(expectedPath);
      expect(seenHeaders.Authorization).toBe(`Bearer ${FAKE_TOKEN}`);
      expect(Object.hasOwn(seenHeaders, "ChatGPT-Account-Id")).toBe(false);
      expect("windows" in result).toBe(true);
    }
  });

  test("returns auth with sign in hint when auth file or tokens.access_token is missing", async () => {
    const missingFile = await readCodexQuota({
      homeDir: () => FAKE_HOME,
      env: {},
      readFile: () => {
        throw new Error("ENOENT");
      },
      fetch: (async () => {
        throw new Error("should not fetch");
      }) as unknown as typeof fetch,
      nowMs: () => 100,
    });
    expect(missingFile).toEqual({
      source: "codex",
      fetchedAtMs: 100,
      error: { kind: "auth", hint: "sign in with Codex CLI again" },
    });

    for (const content of [
      JSON.stringify({}),
      JSON.stringify({ tokens: {} }),
      JSON.stringify({ tokens: { access_token: "" } }),
      JSON.stringify({ tokens: { access_token: "   ", account_id: FAKE_ACCOUNT } }),
    ]) {
      const result = await readCodexQuota({
        homeDir: () => FAKE_HOME,
        env: {},
        readFile: () => content,
        fetch: (async () => {
          throw new Error("should not fetch");
        }) as unknown as typeof fetch,
        nowMs: () => 150,
      });
      expect(result).toEqual({
        source: "codex",
        fetchedAtMs: 150,
        error: { kind: "auth", hint: "sign in with Codex CLI again" },
      });
      expect(JSON.stringify(result)).not.toContain(FAKE_ACCOUNT);
    }
  });

  test("returns malformed for invalid JSON in auth.json without leaking contents", async () => {
    const raw = `{corrupt ${FAKE_TOKEN} ${FAKE_ACCOUNT}`;
    const result = await readCodexQuota({
      homeDir: () => FAKE_HOME,
      env: {},
      readFile: () => raw,
      fetch: (async () => {
        throw new Error("should not fetch");
      }) as unknown as typeof fetch,
      nowMs: () => 250,
    });
    expect(result).toEqual({
      source: "codex",
      fetchedAtMs: 250,
      error: { kind: "malformed" },
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(FAKE_TOKEN);
    expect(serialized).not.toContain(FAKE_ACCOUNT);
  });

  test("maps 401/403 to auth with hint and 500/network/timeout/malformed without leaking credentials", async () => {
    const authContent = JSON.stringify({
      tokens: { access_token: FAKE_TOKEN, account_id: FAKE_ACCOUNT },
    });

    for (const [status, expectedError] of [
      [401, { kind: "auth", hint: "sign in with Codex CLI again" }],
      [403, { kind: "auth", hint: "sign in with Codex CLI again" }],
      [500, { kind: "http", status: 500 }],
    ] as const) {
      const result = await readCodexQuota({
        homeDir: () => FAKE_HOME,
        env: {},
        readFile: () => authContent,
        fetch: (async () => new Response(`${FAKE_TOKEN}:${FAKE_ACCOUNT}`, { status })) as unknown as typeof fetch,
        nowMs: () => 300,
      });
      expect(result).toEqual({
        source: "codex",
        fetchedAtMs: 300,
        error: expectedError,
      });
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(FAKE_TOKEN);
      expect(serialized).not.toContain(FAKE_ACCOUNT);
    }

    const networkErr = await readCodexQuota({
      homeDir: () => FAKE_HOME,
      env: {},
      readFile: () => authContent,
      fetch: (async () => {
        throw new Error(`ECONNRESET ${FAKE_TOKEN} ${FAKE_ACCOUNT}`);
      }) as unknown as typeof fetch,
      nowMs: () => 400,
    });
    expect(networkErr).toEqual({ source: "codex", fetchedAtMs: 400, error: { kind: "network" } });
    expect(JSON.stringify(networkErr)).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(networkErr)).not.toContain(FAKE_ACCOUNT);

    const noWindows = await readCodexQuota({
      homeDir: () => FAKE_HOME,
      env: {},
      readFile: () => authContent,
      fetch: (async () =>
        jsonResponse({ rate_limit: { primary_window: null, secondary_window: null } })) as unknown as typeof fetch,
      nowMs: () => 500,
    });
    expect(noWindows).toEqual({ source: "codex", fetchedAtMs: 500, error: { kind: "malformed" } });

    const timedOut = await readCodexQuota({
      homeDir: () => FAKE_HOME,
      env: {},
      readFile: () => authContent,
      fetch: ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("missing signal"));
            return;
          }
          signal.addEventListener("abort", () => reject(new Error(`aborted ${FAKE_TOKEN}`)), { once: true });
        })) as unknown as typeof fetch,
      nowMs: () => 600,
      timeoutMs: 10,
    });
    expect(timedOut).toEqual({ source: "codex", fetchedAtMs: 600, error: { kind: "timeout" } });
    expect(JSON.stringify(timedOut)).not.toContain(FAKE_TOKEN);
  });

  test("is registered in DISPLAY_QUOTA_SOURCES with restricted:false and enabled by default without warning", () => {
    const entry = DISPLAY_QUOTA_SOURCES.find((s) => s.name === "codex");
    expect(entry).toEqual({
      name: "codex",
      restricted: false,
      read: expect.any(Function),
    });

    expect(enabledDisplaySources(undefined).map((s) => s.provider)).toContain("codex");
    expect(enabledDisplaySources({ sources: { codex: { enabled: false } } }).map((s) => s.provider)).not.toContain(
      "codex",
    );
  });
});
