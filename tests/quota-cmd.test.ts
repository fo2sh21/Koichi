import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { runCli } from "../src/runtime/cli.ts";
import { runQuotaCommand } from "../src/runtime/quota-cmd.ts";
import { buildQuotaGate, quotaChain } from "../src/runtime/quota-gate.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(config?: Record<string, unknown>): { base: string; state: string; proj: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-quota-cmd-"));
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

function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void> | void): Promise<void> | void {
  const keys = Object.keys(overrides);
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    const next = overrides[k];
    if (next === undefined) delete process.env[k];
    else process.env[k] = next;
  }
  const restore = () => {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  try {
    const res = fn();
    if (res && typeof (res as Promise<void>).then === "function") {
      return (res as Promise<void>).finally(restore);
    }
    restore();
    return res;
  } catch (e) {
    restore();
    throw e;
  }
}

const CLEAN_ENV = {
  OPENCODE_GO_API_KEY: undefined,
  DEEPSEEK_API_KEY: undefined,
  OPENROUTER_API_KEY: undefined,
  [USER_CONFIG_ENV]: undefined,
};

describe("quota command", () => {
  test("prints provider header and one line per window using injected reader", async () => {
    const { state, proj } = setup({ providers: { "opencode-go": { apiKey: "test-go-key" } } });
    await withEnv(CLEAN_ENV, async () => {
      const res = await runQuotaCommand({ knownTools: defaultCatalog().knownTools, stateDir: state, projectRoot: proj }, async () => ({
        source: "opencode-go",
        fetchedAtMs: 1_700_000_000_000,
        windows: [
          { id: "rolling", percent: 42, resetsAt: "2026-11-19T15:00:00Z", limited: false, confidence: "reported" },
          { id: "weekly", percent: 5, resetsAt: "2026-11-24T00:00:00Z", limited: false, confidence: "reported" },
          { id: "monthly", percent: 100, resetsAt: null, limited: false, confidence: "reported" },
        ],
      }));
      expect(res.exitCode).toBe(0);
      expect(res.output).toBe(
        [
          "opencode-go",
          "rolling   42%  resets 2026-11-19T15:00:00Z",
          "weekly     5%  resets 2026-11-24T00:00:00Z",
          "monthly  100%",
        ].join("\n"),
      );
    });
  });

  test("prints limited instead of percent when a window is limited", async () => {
    const { state, proj } = setup({ providers: { "opencode-go": { apiKey: "test-go-key" } } });
    await withEnv(CLEAN_ENV, async () => {
      const res = await runQuotaCommand({ knownTools: defaultCatalog().knownTools, stateDir: state, projectRoot: proj }, async () => ({
        source: "opencode-go",
        fetchedAtMs: 1_700_000_000_000,
        windows: [
          { id: "rolling", percent: 85, resetsAt: "2026-11-19T15:00:00Z", limited: true, confidence: "reported" },
        ],
      }));
      expect(res.exitCode).toBe(0);
      expect(res.output).toBe(["opencode-go", "rolling  limited  resets 2026-11-19T15:00:00Z"].join("\n"));
    });
  });

  test("prints headers, windows, and balances for several providers", async () => {
    const { state, proj } = setup({
      fallback: ["deepseek/deepseek-flash", "openrouter/qwen/qwen3", "local"],
      providers: {
        "opencode-go": { apiKey: "go-key" },
        deepseek: { apiKey: "ds-key" },
        openrouter: { baseUrl: "https://openrouter.ai/api/v1", apiKey: "or-key" },
        local: { baseUrl: "http://127.0.0.1:11434/v1", model: "q" },
      },
    });
    await withEnv(CLEAN_ENV, async () => {
      const res = await runQuotaCommand({ knownTools: defaultCatalog().knownTools, stateDir: state, projectRoot: proj }, async (source) => {
        if (source.provider === "opencode-go") {
          return {
            source: "opencode-go",
            fetchedAtMs: 1,
            windows: [
              { id: "rolling", percent: 15, resetsAt: "2026-11-19T15:00:00Z", limited: false, confidence: "reported" },
            ],
          };
        }
        if (source.provider === "deepseek") {
          return {
            source: "deepseek",
            fetchedAtMs: 2,
            windows: [],
            balances: [{ currency: "USD", amount: 12.4, available: true }],
          };
        }
        return {
          source: "openrouter",
          fetchedAtMs: 3,
          windows: [{ id: "key-limit", percent: 25, resetsAt: null, limited: false, confidence: "reported" }],
          balances: [{ currency: "USD", amount: 0, available: false }],
        };
      });
      expect(res.exitCode).toBe(0);
      expect(res.output).toBe(
        [
          "opencode-go",
          "rolling   15%  resets 2026-11-19T15:00:00Z",
          "deepseek",
          "balance  12.40 USD",
          "openrouter",
          "key-limit  25%",
          "balance  0.00 USD  unavailable",
        ].join("\n"),
      );
    });
  });

  test("exits 0 when one source fails and another succeeds, and exits 1 only when every source failed", async () => {
    const { state, proj } = setup({
      fallback: ["deepseek/deepseek-flash"],
      providers: {
        "opencode-go": { apiKey: "go-key" },
        deepseek: { apiKey: "ds-key" },
      },
    });
    await withEnv(CLEAN_ENV, async () => {
      const partial = await runQuotaCommand({ knownTools: defaultCatalog().knownTools, stateDir: state, projectRoot: proj }, async (source) => {
        if (source.provider === "opencode-go") {
          return { source: "opencode-go", fetchedAtMs: 1, error: { kind: "auth", status: 401 } };
        }
        return {
          source: "deepseek",
          fetchedAtMs: 2,
          windows: [],
          balances: [{ currency: "USD", amount: 12.4, available: true }],
        };
      });
      expect(partial.exitCode).toBe(0);
      expect(partial.output).toBe(["opencode-go", "auth", "deepseek", "balance  12.40 USD"].join("\n"));

      const allFailed = await runQuotaCommand({ knownTools: defaultCatalog().knownTools, stateDir: state, projectRoot: proj }, async (source) => ({
        source: source.provider,
        fetchedAtMs: 1,
        error: { kind: source.provider === "opencode-go" ? "auth" : "network" },
      }));
      expect(allFailed.exitCode).toBe(1);
      expect(allFailed.output).toBe(["opencode-go", "auth", "deepseek", "network"].join("\n"));
    });
  });

  test("prints no quota source configured and exits 1 when no source key exists", async () => {
    const { base, state, proj } = setup();
    let readerCalled = false;
    await withEnv(CLEAN_ENV, async () => {
      const res = await runQuotaCommand({ knownTools: defaultCatalog().knownTools, stateDir: state, projectRoot: proj }, async () => {
        readerCalled = true;
        return { source: "opencode-go", fetchedAtMs: 0, windows: [] };
      });
      expect(readerCalled).toBe(false);
      expect(res.exitCode).toBe(1);
      expect(res.output).toBe("no quota source configured");

      const cliRes = await runCli(["quota", "--state-dir", state, "--project-root", proj, "--db", join(base, "runs.db")]);
      expect(cliRes.exitCode).toBe(1);
      expect(cliRes.output).toBe("no quota source configured");
    });
  });
});

describe("buildQuotaGate", () => {
  test("extracts provider names from fallback specs", () => {
    expect(quotaChain(["deepseek/deepseek-flash", "openrouter/qwen/qwen3", "local"])).toEqual([
      "opencode-go",
      "deepseek",
      "openrouter",
      "local",
    ]);
  });

  test("builds sources for opencode-go, deepseek, and openrouter when keys resolve; skips others and disabled gates", async () => {
    await withEnv(CLEAN_ENV, async () => {
      expect(buildQuotaGate(["local"], { local: { baseUrl: "http://127.0.0.1:9/v1" } })).toBeUndefined();
      expect(buildQuotaGate(["opencode-go"], undefined)).toBeUndefined();
      expect(buildQuotaGate(["opencode-go"], { "opencode-go": { apiKey: "" } })).toBeUndefined();
      expect(
        buildQuotaGate(["opencode-go"], { "opencode-go": { apiKey: "test-key" } }, { enabled: false }),
      ).toBeUndefined();

      const gate = buildQuotaGate(
        ["opencode-go", "deepseek", "openrouter", "local", "deepseek"],
        {
          "opencode-go": { apiKey: "go-key" },
          deepseek: { apiKey: "ds-key" },
          openrouter: { apiKey: "or-key" },
          local: { baseUrl: "http://127.0.0.1:9/v1" },
        },
        { stopAtPercent: 80, minBalance: 1.5, everyTurns: 3 },
      );
      expect(gate?.sources.map((s) => s.provider)).toEqual(["opencode-go", "deepseek", "openrouter"]);
      expect(gate?.chain).toEqual(["opencode-go", "deepseek", "openrouter", "local", "deepseek"]);
      expect(gate?.stopAtPercent).toBe(80);
      expect(gate?.minBalance).toBe(1.5);
      expect(gate?.everyTurns).toBe(3);

      const defaultGate = buildQuotaGate(["opencode-go"], { "opencode-go": { apiKey: "go-key" } });
      expect(defaultGate?.stopAtPercent).toBe(95);
      expect(defaultGate?.minBalance).toBe(0);
      expect(defaultGate?.everyTurns).toBe(10);
    });
  });

  test("wires opencode-go, deepseek, and openrouter readers to fetch", async () => {
    const gate = buildQuotaGate(["opencode-go", "deepseek", "openrouter"], {
      "opencode-go": { apiKey: "go-key" },
      deepseek: { apiKey: "ds-key" },
      openrouter: { apiKey: "or-key" },
    });
    expect(gate).toBeDefined();

    const origFetch = globalThis.fetch;
    const seenAuths: Record<string, string | null> = {};
    let seenOrgId: string | null = null;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      seenAuths[url] = headers.get("authorization");
      if (url.includes("/usage")) {
        seenOrgId = headers.get("x-opencode-org-id");
        return new Response(
          JSON.stringify({ usage: { rolling: { status: "ok", percent: 42, resetsAt: "2026-11-19T15:00:00Z" } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/user/balance")) {
        return new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [{ currency: "USD", total_balance: "12.40", granted_balance: "0", topped_up_balance: "12.40" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/api/v1/key")) {
        return new Response(JSON.stringify({ data: { limit: 10, limit_remaining: 7, usage: 3 } }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ data: { total_credits: 20, total_usage: 7.6 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      await withEnv({ OPENCODE_ORG_ID: "org-123" }, async () => {
        const readings = await Promise.all(gate!.sources.map((s) => s.read()));
        expect(readings.map((r) => r.source)).toEqual(["opencode-go", "deepseek", "openrouter"]);
        expect(seenOrgId).toBe("org-123");
        expect(seenAuths["https://opencode.ai/zen/go/v1/usage"]).toBe("Bearer go-key");
        expect(seenAuths["https://api.deepseek.com/user/balance"]).toBe("Bearer ds-key");
        expect(seenAuths["https://openrouter.ai/api/v1/key"]).toBe("Bearer or-key");
        expect(seenAuths["https://openrouter.ai/api/v1/credits"]).toBe("Bearer or-key");
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("runCli passes quota gate to run and resume", async () => {
    const { base, state, proj } = setup({
      providers: { "opencode-go": { apiKey: "test-go-key" } },
      quota: { stopAtPercent: 90, everyTurns: 1 },
    });
    const manifest: GraphManifestSpec = {
      id: "quota-cli-loop",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-1",
      nodes: [
        {
          id: "loop-1",
          kind: "loop",
          declaredEffectClass: "read",
          maxIterations: 4,
          terminationCondition: { op: "eq", path: "done", value: true },
        },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    };
    const manifestPath = join(base, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");
    const dbPath = join(base, "runs.db");

    const origFetch = globalThis.fetch;
    let quotaCalls = 0;
    let modelCalls = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/usage")) {
        quotaCalls++;
        const percent = quotaCalls === 1 ? 98 : 20;
        return new Response(
          JSON.stringify({
            usage: { rolling: { status: "ok", percent, resetsAt: "2026-11-19T15:00:00Z" } },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      modelCalls++;
      const sse = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}`,
        "data: [DONE]",
        "",
      ].join("\n\n");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    try {
      await withEnv(CLEAN_ENV, async () => {
        const paused = await runCli([
          "run",
          manifestPath,
          "--run-id",
          "q-cli-1",
          "--state-dir",
          state,
          "--project-root",
          proj,
          "--db",
          dbPath,
        ]);
        expect(paused.exitCode).toBe(0);
        expect((paused.output as { status: string; pauseReason?: string }).status).toBe("paused");
        expect((paused.output as { pauseReason?: string }).pauseReason).toBe("budget_threshold");
        expect(quotaCalls).toBe(1);
        expect(modelCalls).toBe(0);

        const resumed = await runCli([
          "resume",
          "q-cli-1",
          "--state-dir",
          state,
          "--project-root",
          proj,
          "--db",
          dbPath,
        ]);
        expect(resumed.exitCode).toBe(0);
        expect((resumed.output as { status: string }).status).toBe("succeeded");
        expect(quotaCalls).toBe(2);
        expect(modelCalls).toBe(1);

        const db = openLog(dbPath);
        try {
          const readings = readRun(db, "q-cli-1").filter((e) => e.kind === "quota.reading");
          expect(readings).toHaveLength(2);
        } finally {
          db.close();
        }
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("runCli passes fallback provider names in chain to quota gate", async () => {
    const { base, state, proj } = setup({
      fallback: ["deepseek/deepseek-flash"],
      providers: {
        "opencode-go": { apiKey: "test-go-key" },
        deepseek: { apiKey: "test-ds-key" },
      },
      quota: { stopAtPercent: 90, minBalance: 1, everyTurns: 1 },
    });
    const manifest: GraphManifestSpec = {
      id: "quota-cli-chain",
      version: "1.0.0",
      tier: "direct",
      entryNodeId: "loop-1",
      nodes: [
        {
          id: "loop-1",
          kind: "loop",
          declaredEffectClass: "read",
          maxIterations: 4,
          terminationCondition: { op: "eq", path: "done", value: true },
        },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [{ from: "loop-1", to: "stop-1" }],
    };
    const manifestPath = join(base, "manifest.json");
    writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");
    const dbPath = join(base, "runs.db");

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/usage")) {
        return new Response(
          JSON.stringify({ usage: { rolling: { status: "ok", percent: 98, resetsAt: null } } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("/user/balance")) {
        return new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [{ currency: "USD", total_balance: "10.00", granted_balance: "0", topped_up_balance: "10.00" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const sse = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } })}`,
        "data: [DONE]",
        "",
      ].join("\n\n");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch;

    try {
      await withEnv(CLEAN_ENV, async () => {
        const res = await runCli([
          "run",
          manifestPath,
          "--run-id",
          "q-cli-chain",
          "--state-dir",
          state,
          "--project-root",
          proj,
          "--db",
          dbPath,
        ]);
        expect(res.exitCode).toBe(0);
        expect((res.output as { status: string }).status).toBe("succeeded");
        const db = openLog(dbPath);
        try {
          const sources = readRun(db, "q-cli-chain")
            .filter((e) => e.kind === "quota.reading")
            .map((e) => JSON.parse(e.payload).source);
          expect(sources).toEqual(["opencode-go", "deepseek"]);
        } finally {
          db.close();
        }
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
