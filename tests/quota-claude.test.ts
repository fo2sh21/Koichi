import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parseClaudeQuota, readClaudeQuota } from "../src/runtime/quota/claude.ts";
import { DISPLAY_QUOTA_SOURCES, enabledDisplaySources } from "../src/runtime/quota/registry.ts";

const FAKE_HOME = "/virtual-test-root/claude-user";
const CREDENTIALS_PATH = join(FAKE_HOME, ".claude", ".credentials.json");
const FAKE_TOKEN = "claude-oauth-fixture-001";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("parseClaudeQuota", () => {
  test("parses five_hour, seven_day, seven_day_opus, seven_day_sonnet in order", () => {
    const windows = parseClaudeQuota({
      seven_day_sonnet: { utilization: 12, resets_at: "2026-11-24T00:00:00Z" },
      seven_day: { utilization: 64.5, resets_at: "2026-11-23T12:00:00Z" },
      five_hour: { utilization: 100, resets_at: "2026-11-19T18:00:00Z" },
      seven_day_opus: { utilization: 0, resets_at: null },
      extra_ignored: { utilization: 50, resets_at: "2026-11-20T00:00:00Z" },
    });

    expect(windows).toEqual([
      { id: "five_hour", percent: 100, resetsAt: "2026-11-19T18:00:00Z", limited: true, confidence: "reported" },
      { id: "seven_day", percent: 64.5, resetsAt: "2026-11-23T12:00:00Z", limited: false, confidence: "reported" },
      { id: "seven_day_opus", percent: 0, resetsAt: null, limited: false, confidence: "reported" },
      { id: "seven_day_sonnet", percent: 12, resetsAt: "2026-11-24T00:00:00Z", limited: false, confidence: "reported" },
    ]);
  });

  test("clamps utilization to 0..100 and marks limited when utilization >= 100", () => {
    const windows = parseClaudeQuota({
      five_hour: { utilization: -10, resets_at: "not-a-date" },
      seven_day: { utilization: 125, resets_at: "2026-11-23T12:00:00+00:00" },
    });

    expect(windows).toEqual([
      { id: "five_hour", percent: 0, resetsAt: null, limited: false, confidence: "reported" },
      { id: "seven_day", percent: 100, resetsAt: "2026-11-23T12:00:00+00:00", limited: true, confidence: "reported" },
    ]);
  });

  test("skips null, missing, non-object, or non-finite utilization windows and returns null when none remain", () => {
    expect(
      parseClaudeQuota({
        five_hour: null,
        seven_day: "bad",
        seven_day_opus: { utilization: Number.NaN, resets_at: "2026-11-20T00:00:00Z" },
        seven_day_sonnet: { utilization: 33, resets_at: "2026-11-24T00:00:00Z" },
      }),
    ).toEqual([
      { id: "seven_day_sonnet", percent: 33, resetsAt: "2026-11-24T00:00:00Z", limited: false, confidence: "reported" },
    ]);

    expect(
      parseClaudeQuota({
        five_hour: null,
        seven_day: null,
        seven_day_opus: null,
        seven_day_sonnet: null,
      }),
    ).toBeNull();
    expect(parseClaudeQuota({ five_hour: { utilization: Number.POSITIVE_INFINITY } })).toBeNull();
    expect(parseClaudeQuota({ five_hour: { utilization: "50" } })).toBeNull();
    expect(parseClaudeQuota({})).toBeNull();
    expect(parseClaudeQuota(null)).toBeNull();
  });
});

describe("readClaudeQuota", () => {
  test("reads credentials, sends expected GET headers, and never leaks or logs token", async () => {
    let readPath = "";
    let seenUrl = "";
    let seenInit: RequestInit | undefined;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(input);
      seenInit = init;
      return jsonResponse({
        five_hour: { utilization: 22, resets_at: "2026-11-19T18:00:00Z" },
        seven_day: { utilization: 48, resets_at: "2026-11-24T00:00:00Z" },
        seven_day_opus: null,
        seven_day_sonnet: { utilization: 10, resets_at: null },
      });
    }) as unknown as typeof fetch;

    const logs: string[] = [];
    const origLog = console.log;
    const origError = console.error;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    console.error = (...args: unknown[]) => logs.push(args.map(String).join(" "));
    let result;
    try {
      result = await readClaudeQuota({
        homeDir: () => FAKE_HOME,
        readFile: (path) => {
          readPath = path;
          if (path !== CREDENTIALS_PATH) throw new Error(`unexpected path: ${path}`);
          return JSON.stringify({
            claudeAiOauth: {
              accessToken: FAKE_TOKEN,
              scopes: ["user:inference", "user:profile"],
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

    expect(readPath).toBe(CREDENTIALS_PATH);
    expect(seenUrl).toBe("https://api.anthropic.com/api/oauth/usage");
    expect(seenInit?.method).toBe("GET");
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    expect(headers["anthropic-beta"]).toBe("oauth-2025-04-20");
    expect(headers.Accept).toBe("application/json");

    expect(result).toEqual({
      source: "claude",
      fetchedAtMs: 1700000000000,
      windows: [
        { id: "five_hour", percent: 22, resetsAt: "2026-11-19T18:00:00Z", limited: false, confidence: "reported" },
        { id: "seven_day", percent: 48, resetsAt: "2026-11-24T00:00:00Z", limited: false, confidence: "reported" },
        { id: "seven_day_sonnet", percent: 10, resetsAt: null, limited: false, confidence: "reported" },
      ],
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_TOKEN);
    expect(logs).toEqual([]);
  });

  test("allows missing or non-array scopes field when accessToken is present", async () => {
    for (const extra of [{}, { scopes: null }]) {
      const result = await readClaudeQuota({
        homeDir: () => FAKE_HOME,
        readFile: () =>
          JSON.stringify({
            claudeAiOauth: {
              accessToken: FAKE_TOKEN,
              ...extra,
            },
          }),
        fetch: (async () =>
          jsonResponse({
            five_hour: { utilization: 5, resets_at: null },
          })) as unknown as typeof fetch,
        nowMs: () => 200,
      });
      expect("windows" in result).toBe(true);
    }
  });

  test("returns auth with setup-token scope hint when scopes array lacks user:profile", async () => {
    for (const scopes of [[], ["user:inference"]]) {
      const result = await readClaudeQuota({
        homeDir: () => FAKE_HOME,
        readFile: () =>
          JSON.stringify({
            claudeAiOauth: {
              accessToken: FAKE_TOKEN,
              scopes,
            },
          }),
        fetch: (async () => {
          throw new Error("should not fetch");
        }) as unknown as typeof fetch,
        nowMs: () => 250,
      });

      expect(result).toEqual({
        source: "claude",
        fetchedAtMs: 250,
        error: {
          kind: "auth",
          hint: "this login lacks the user:profile scope; sign in with Claude Code (not setup-token)",
        },
      });
      expect(JSON.stringify(result)).not.toContain(FAKE_TOKEN);
    }
  });

  test("returns auth with sign in hint when credentials file or claudeAiOauth.accessToken is missing", async () => {
    const missingFile = await readClaudeQuota({
      homeDir: () => FAKE_HOME,
      readFile: () => {
        throw new Error("ENOENT");
      },
      fetch: (async () => {
        throw new Error("should not fetch");
      }) as unknown as typeof fetch,
      nowMs: () => 100,
    });
    expect(missingFile).toEqual({
      source: "claude",
      fetchedAtMs: 100,
      error: { kind: "auth", hint: "sign in with Claude Code again" },
    });

    for (const content of [
      JSON.stringify({}),
      JSON.stringify({ claudeAiOauth: {} }),
      JSON.stringify({ claudeAiOauth: { accessToken: "" } }),
      JSON.stringify({ claudeAiOauth: { accessToken: "   ", scopes: ["user:profile"] } }),
    ]) {
      const result = await readClaudeQuota({
        homeDir: () => FAKE_HOME,
        readFile: () => content,
        fetch: (async () => {
          throw new Error("should not fetch");
        }) as unknown as typeof fetch,
        nowMs: () => 150,
      });
      expect(result).toEqual({
        source: "claude",
        fetchedAtMs: 150,
        error: { kind: "auth", hint: "sign in with Claude Code again" },
      });
    }
  });

  test("returns malformed for invalid JSON or non-object credentials without leaking contents", async () => {
    for (const raw of [`{corrupt ${FAKE_TOKEN}`, "[]"]) {
      const result = await readClaudeQuota({
        homeDir: () => FAKE_HOME,
        readFile: () => raw,
        fetch: (async () => {
          throw new Error("should not fetch");
        }) as unknown as typeof fetch,
        nowMs: () => 300,
      });
      expect(result).toEqual({
        source: "claude",
        fetchedAtMs: 300,
        error: { kind: "malformed" },
      });
      expect(JSON.stringify(result)).not.toContain(FAKE_TOKEN);
    }
  });

  test("maps 401/403, 500, network, timeout, and all-null windows without leaking token", async () => {
    const credsContent = JSON.stringify({
      claudeAiOauth: { accessToken: FAKE_TOKEN, scopes: ["user:profile"] },
    });

    for (const [status, expectedError] of [
      [401, { kind: "auth", hint: "sign in with Claude Code again" }],
      [403, { kind: "auth", hint: "sign in with Claude Code again" }],
      [500, { kind: "http", status: 500 }],
    ] as const) {
      const result = await readClaudeQuota({
        homeDir: () => FAKE_HOME,
        readFile: () => credsContent,
        fetch: (async () => new Response(`denied ${FAKE_TOKEN}`, { status })) as unknown as typeof fetch,
        nowMs: () => 400,
      });
      expect(result).toEqual({
        source: "claude",
        fetchedAtMs: 400,
        error: expectedError,
      });
      expect(JSON.stringify(result)).not.toContain(FAKE_TOKEN);
    }

    const networkErr = await readClaudeQuota({
      homeDir: () => FAKE_HOME,
      readFile: () => credsContent,
      fetch: (async () => {
        throw new Error(`ECONNRESET ${FAKE_TOKEN}`);
      }) as unknown as typeof fetch,
      nowMs: () => 500,
    });
    expect(networkErr).toEqual({ source: "claude", fetchedAtMs: 500, error: { kind: "network" } });
    expect(JSON.stringify(networkErr)).not.toContain(FAKE_TOKEN);

    const noLimits = await readClaudeQuota({
      homeDir: () => FAKE_HOME,
      readFile: () => credsContent,
      fetch: (async () =>
        jsonResponse({
          five_hour: null,
          seven_day: null,
          seven_day_opus: null,
          seven_day_sonnet: null,
        })) as unknown as typeof fetch,
      nowMs: () => 600,
    });
    expect(noLimits).toEqual({
      source: "claude",
      fetchedAtMs: 600,
      error: { kind: "malformed", hint: "no plan limits reported" },
    });

    const timedOut = await readClaudeQuota({
      homeDir: () => FAKE_HOME,
      readFile: () => credsContent,
      fetch: ((_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (!signal) {
            reject(new Error("missing signal"));
            return;
          }
          signal.addEventListener("abort", () => reject(new Error(`aborted ${FAKE_TOKEN}`)), { once: true });
        })) as unknown as typeof fetch,
      nowMs: () => 700,
      timeoutMs: 10,
    });
    expect(timedOut).toEqual({ source: "claude", fetchedAtMs: 700, error: { kind: "timeout" } });
    expect(JSON.stringify(timedOut)).not.toContain(FAKE_TOKEN);
  });

  test("is registered in DISPLAY_QUOTA_SOURCES as restricted and opt-in", () => {
    const entry = DISPLAY_QUOTA_SOURCES.find((s) => s.name === "claude");
    expect(entry).toEqual({
      name: "claude",
      restricted: true,
      read: expect.any(Function),
    });
    expect(enabledDisplaySources(undefined).map((s) => s.provider)).not.toContain("claude");
    expect(enabledDisplaySources({ sources: { claude: { enabled: true } } }).map((s) => s.provider)).toContain(
      "claude",
    );
  });
});
