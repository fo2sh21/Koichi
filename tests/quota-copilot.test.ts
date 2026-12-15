import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { runQuotaCommand } from "../src/runtime/quota-cmd.ts";
import { parseCopilotQuota, readCopilotQuota } from "../src/runtime/quota/copilot.ts";
import { DISPLAY_QUOTA_SOURCES, enabledDisplaySources } from "../src/runtime/quota/registry.ts";

const FAKE_TOKEN = "copilot-oauth-fixture-001";
const CONFIG_TOKEN = "copilot-config-fixture-002";

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("parseCopilotQuota", () => {
  test("parses premium_interactions as premium and chat as chat with ISO quota_reset_date", () => {
    const windows = parseCopilotQuota({
      quota_reset_date: "2026-12-01T00:00:00Z",
      quota_snapshots: {
        chat: { percent_remaining: 80, unlimited: false },
        premium_interactions: { percent_remaining: 35.5, unlimited: false },
        completions: { percent_remaining: 50, unlimited: false },
      },
    });

    expect(windows).toEqual([
      { id: "premium", percent: 64.5, resetsAt: "2026-12-01T00:00:00Z", limited: false, confidence: "reported" },
      { id: "chat", percent: 20, resetsAt: "2026-12-01T00:00:00Z", limited: false, confidence: "reported" },
    ]);
  });

  test("accepts YYYY-MM-DD quota_reset_date and clamps percent to 0..100", () => {
    const windows = parseCopilotQuota({
      quota_reset_date: "2026-12-01",
      quota_snapshots: {
        premium_interactions: { percent_remaining: -10 },
        chat: { percent_remaining: 120 },
      },
    });

    expect(windows).toEqual([
      { id: "premium", percent: 100, resetsAt: "2026-12-01", limited: true, confidence: "reported" },
      { id: "chat", percent: 0, resetsAt: "2026-12-01", limited: false, confidence: "reported" },
    ]);
  });

  test("sets resetsAt to null when quota_reset_date is missing or invalid", () => {
    for (const bad of [undefined, null, 12345, "not-a-date", ""]) {
      const windows = parseCopilotQuota({
        ...(bad !== undefined ? { quota_reset_date: bad } : {}),
        quota_snapshots: {
          premium_interactions: { percent_remaining: 0 },
        },
      });
      expect(windows).toEqual([
        { id: "premium", percent: 100, resetsAt: null, limited: true, confidence: "reported" },
      ]);
    }
  });

  test("skips missing, non-object, unlimited, and non-finite snapshots and returns null when none remain", () => {
    expect(
      parseCopilotQuota({
        quota_reset_date: "2026-12-01",
        quota_snapshots: {
          premium_interactions: { percent_remaining: 25, unlimited: true },
          chat: { percent_remaining: 40, unlimited: false },
        },
      }),
    ).toEqual([
      { id: "chat", percent: 60, resetsAt: "2026-12-01", limited: false, confidence: "reported" },
    ]);

    expect(
      parseCopilotQuota({
        quota_snapshots: {
          premium_interactions: null,
          chat: "bad",
        },
      }),
    ).toBeNull();

    expect(
      parseCopilotQuota({
        quota_snapshots: {
          premium_interactions: { percent_remaining: Number.NaN },
          chat: { percent_remaining: Number.POSITIVE_INFINITY },
        },
      }),
    ).toBeNull();

    expect(
      parseCopilotQuota({
        quota_snapshots: {
          premium_interactions: { percent_remaining: "50" },
          chat: { percent_remaining: 10, unlimited: true },
        },
      }),
    ).toBeNull();

    expect(parseCopilotQuota({ quota_snapshots: {} })).toBeNull();
    expect(parseCopilotQuota({ quota_snapshots: null })).toBeNull();
    expect(parseCopilotQuota({})).toBeNull();
    expect(parseCopilotQuota(null)).toBeNull();
  });
});

describe("readCopilotQuota", () => {
  test("reads env token first, sends expected GET headers, and never leaks or logs token", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(input);
      seenInit = init;
      return jsonResponse({
        quota_reset_date: "2026-12-01",
        quota_snapshots: {
          premium_interactions: { percent_remaining: 72, unlimited: false },
          chat: { percent_remaining: 0, unlimited: true },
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
      result = await readCopilotQuota({
        env: { GITHUB_COPILOT_TOKEN: FAKE_TOKEN },
        config: { sources: { copilot: { enabled: true, token: CONFIG_TOKEN } } },
        fetch: fakeFetch,
        nowMs: () => 1700000000000,
      });
    } finally {
      console.log = origLog;
      console.error = origError;
    }

    expect(seenUrl).toBe("https://api.github.com/copilot_internal/user");
    expect(seenInit?.method).toBe("GET");
    const headers = seenInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`token ${FAKE_TOKEN}`);
    expect(headers.Accept).toBe("application/json");
    expect(headers["X-Github-Api-Version"]).toBe("2025-04-01");

    expect(result).toEqual({
      source: "copilot",
      fetchedAtMs: 1700000000000,
      windows: [
        { id: "premium", percent: 28, resetsAt: "2026-12-01", limited: false, confidence: "reported" },
      ],
    });
    expect(JSON.stringify(result)).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(result)).not.toContain(CONFIG_TOKEN);
    expect(logs).toEqual([]);
  });

  test("falls back to config quota.sources.copilot.token when env token is absent or blank", async () => {
    for (const env of [{}, { GITHUB_COPILOT_TOKEN: "" }, { GITHUB_COPILOT_TOKEN: "   " }]) {
      let seenAuth = "";
      const result = await readCopilotQuota({
        env,
        config: { sources: { copilot: { enabled: true, token: CONFIG_TOKEN } } },
        fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
          seenAuth = (init?.headers as Record<string, string>).Authorization ?? "";
          return jsonResponse({
            quota_reset_date: "2026-12-01T00:00:00Z",
            quota_snapshots: {
              chat: { percent_remaining: 55 },
            },
          });
        }) as unknown as typeof fetch,
        nowMs: () => 200,
      });

      expect(seenAuth).toBe(`token ${CONFIG_TOKEN}`);
      expect(result).toEqual({
        source: "copilot",
        fetchedAtMs: 200,
        windows: [
          { id: "chat", percent: 45, resetsAt: "2026-12-01T00:00:00Z", limited: false, confidence: "reported" },
        ],
      });
      expect(JSON.stringify(result)).not.toContain(CONFIG_TOKEN);
    }
  });

  test("returns auth with setup hint when token is missing in both env and config", async () => {
    for (const [env, config] of [
      [{}, undefined],
      [{ GITHUB_COPILOT_TOKEN: "   " }, { sources: { copilot: { enabled: true } } }],
      [{}, { sources: { copilot: { enabled: true, token: "   " } } }],
    ] as const) {
      const result = await readCopilotQuota({
        env: { ...env },
        config: config ? { ...config } : undefined,
        fetch: (async () => {
          throw new Error("should not fetch");
        }) as unknown as typeof fetch,
        nowMs: () => 100,
      });

      expect(result).toEqual({
        source: "copilot",
        fetchedAtMs: 100,
        error: {
          kind: "auth",
          hint: "set GITHUB_COPILOT_TOKEN or quota.sources.copilot.token",
        },
      });
    }
  });

  test("maps 401/403, 500, network, timeout, and empty snapshots without leaking token", async () => {
    for (const [status, expectedError] of [
      [401, { kind: "auth", hint: "GitHub token rejected" }],
      [403, { kind: "auth", hint: "GitHub token rejected" }],
      [500, { kind: "http", status: 500 }],
    ] as const) {
      const result = await readCopilotQuota({
        env: { GITHUB_COPILOT_TOKEN: FAKE_TOKEN },
        fetch: (async () => new Response(`denied ${FAKE_TOKEN}`, { status })) as unknown as typeof fetch,
        nowMs: () => 400,
      });
      expect(result).toEqual({
        source: "copilot",
        fetchedAtMs: 400,
        error: expectedError,
      });
      expect(JSON.stringify(result)).not.toContain(FAKE_TOKEN);
    }

    const networkErr = await readCopilotQuota({
      env: { GITHUB_COPILOT_TOKEN: FAKE_TOKEN },
      fetch: (async () => {
        throw new Error(`ECONNRESET ${FAKE_TOKEN}`);
      }) as unknown as typeof fetch,
      nowMs: () => 500,
    });
    expect(networkErr).toEqual({ source: "copilot", fetchedAtMs: 500, error: { kind: "network" } });
    expect(JSON.stringify(networkErr)).not.toContain(FAKE_TOKEN);

    const malformed = await readCopilotQuota({
      env: { GITHUB_COPILOT_TOKEN: FAKE_TOKEN },
      fetch: (async () =>
        jsonResponse({
          quota_snapshots: {
            premium_interactions: { unlimited: true, percent_remaining: 100 },
            chat: { unlimited: true, percent_remaining: 100 },
          },
        })) as unknown as typeof fetch,
      nowMs: () => 600,
    });
    expect(malformed).toEqual({
      source: "copilot",
      fetchedAtMs: 600,
      error: { kind: "malformed" },
    });
    expect(JSON.stringify(malformed)).not.toContain(FAKE_TOKEN);

    const timedOut = await readCopilotQuota({
      env: { GITHUB_COPILOT_TOKEN: FAKE_TOKEN },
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
    expect(timedOut).toEqual({ source: "copilot", fetchedAtMs: 700, error: { kind: "timeout" } });
    expect(JSON.stringify(timedOut)).not.toContain(FAKE_TOKEN);
  });

  test("is registered in DISPLAY_QUOTA_SOURCES as restricted and opt-in, receiving merged config", async () => {
    const entry = DISPLAY_QUOTA_SOURCES.find((s) => s.name === "copilot");
    expect(entry).toEqual({
      name: "copilot",
      restricted: true,
      read: expect.any(Function),
    });
    expect(enabledDisplaySources(undefined).map((s) => s.provider)).not.toContain("copilot");

    const base = mkdtempSync(join(tmpdir(), "lma-quota-copilot-"));
    dirs.push(base);
    const state = join(base, "state");
    const proj = join(base, "proj");
    mkdirSync(state, { recursive: true });
    mkdirSync(proj, { recursive: true });
    writeFileSync(
      join(base, "config.json"),
      JSON.stringify({
        quota: {
          sources: {
            codex: { enabled: false },
            copilot: { enabled: true, token: CONFIG_TOKEN },
          },
        },
      }),
      "utf8",
    );

    const origFetch = globalThis.fetch;
    const savedEnv = process.env.GITHUB_COPILOT_TOKEN;
    const savedCfgEnv = process.env[USER_CONFIG_ENV];
    delete process.env.GITHUB_COPILOT_TOKEN;
    delete process.env[USER_CONFIG_ENV];
    let seenAuth = "";
    const warnings: string[] = [];
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      seenAuth = (init?.headers as Record<string, string>).Authorization ?? "";
      return jsonResponse({
        quota_reset_date: "2026-12-01",
        quota_snapshots: {
          premium_interactions: { percent_remaining: 40, unlimited: false },
        },
      });
    }) as unknown as typeof fetch;

    try {
      const res = await runQuotaCommand({ knownTools: defaultCatalog().knownTools,
        stateDir: state,
        projectRoot: proj,
        all: true,
        emitWarning: (line) => warnings.push(line),
      });
      expect(seenAuth).toBe(`token ${CONFIG_TOKEN}`);
      expect(res.exitCode).toBe(0);
      expect(res.output).toBe(["copilot", "premium   60%  resets 2026-12-01"].join("\n"));
      expect(res.output).not.toContain(CONFIG_TOKEN);
      expect(warnings).toEqual(["copilot: unofficial endpoint; the vendor may reject or limit it."]);
    } finally {
      globalThis.fetch = origFetch;
      if (savedEnv === undefined) delete process.env.GITHUB_COPILOT_TOKEN;
      else process.env.GITHUB_COPILOT_TOKEN = savedEnv;
      if (savedCfgEnv === undefined) delete process.env[USER_CONFIG_ENV];
      else process.env[USER_CONFIG_ENV] = savedCfgEnv;
    }
  });
});
