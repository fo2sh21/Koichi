import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { openLog, readRun } from "../src/core/event-log.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { runCli } from "../src/runtime/cli.ts";
import { runQuotaCommand } from "../src/runtime/quota-cmd.ts";
import { buildQuotaGate } from "../src/runtime/quota-gate.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(apiKey?: string): { base: string; state: string; proj: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-quota-cmd-"));
  dirs.push(base);
  const state = join(base, "state");
  const proj = join(base, "proj");
  mkdirSync(state, { recursive: true });
  mkdirSync(proj, { recursive: true });
  if (apiKey !== undefined) {
    writeFileSync(
      join(base, "config.json"),
      JSON.stringify({ providers: { "opencode-go": { apiKey } } }),
      "utf8",
    );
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

describe("quota command", () => {
  test("prints one line per window using injected reader", async () => {
    const { state, proj } = setup("test-go-key");
    await withEnv({ OPENCODE_GO_API_KEY: undefined, [USER_CONFIG_ENV]: undefined }, async () => {
      const res = await runQuotaCommand({ stateDir: state, projectRoot: proj }, async () => ({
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
          "rolling   42%  resets 2026-11-19T15:00:00Z",
          "weekly     5%  resets 2026-11-24T00:00:00Z",
          "monthly  100%",
        ].join("\n"),
      );
    });
  });

  test("prints limited instead of percent when a window is limited", async () => {
    const { state, proj } = setup("test-go-key");
    await withEnv({ OPENCODE_GO_API_KEY: undefined, [USER_CONFIG_ENV]: undefined }, async () => {
      const res = await runQuotaCommand({ stateDir: state, projectRoot: proj }, async () => ({
        source: "opencode-go",
        fetchedAtMs: 1_700_000_000_000,
        windows: [
          { id: "rolling", percent: 85, resetsAt: "2026-11-19T15:00:00Z", limited: true, confidence: "reported" },
        ],
      }));
      expect(res.exitCode).toBe(0);
      expect(res.output).toBe("rolling  limited  resets 2026-11-19T15:00:00Z");
    });
  });

  test("prints the error kind and exits 1 on a reading error", async () => {
    const { state, proj } = setup("test-go-key");
    await withEnv({ OPENCODE_GO_API_KEY: undefined, [USER_CONFIG_ENV]: undefined }, async () => {
      const res = await runQuotaCommand({ stateDir: state, projectRoot: proj }, async () => ({
        source: "opencode-go",
        fetchedAtMs: 1_700_000_000_000,
        error: { kind: "auth", status: 401 },
      }));
      expect(res.exitCode).toBe(1);
      expect(res.output).toBe("auth");
    });
  });

  test("prints no quota source configured and exits 1 when no Go key exists", async () => {
    const { base, state, proj } = setup();
    let readerCalled = false;
    await withEnv({ OPENCODE_GO_API_KEY: undefined, [USER_CONFIG_ENV]: undefined }, async () => {
      const res = await runQuotaCommand({ stateDir: state, projectRoot: proj }, async () => {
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
  test("returns undefined unless provider is opencode-go, key is present, and enabled is not false", () => {
    expect(buildQuotaGate("deepseek", "test-key")).toBeUndefined();
    expect(buildQuotaGate("opencode-go", undefined)).toBeUndefined();
    expect(buildQuotaGate("opencode-go", "")).toBeUndefined();
    expect(buildQuotaGate("opencode-go", "test-key", { enabled: false })).toBeUndefined();
  });

  test("applies defaults and config overrides, and forwards org id to readGoQuota", async () => {
    const defaultGate = buildQuotaGate("opencode-go", "test-key");
    expect(defaultGate?.stopAtPercent).toBe(95);
    expect(defaultGate?.everyTurns).toBe(10);

    const customGate = buildQuotaGate("opencode-go", "test-key", {
      stopAtPercent: 80,
      everyTurns: 3,
      enabled: true,
    });
    expect(customGate?.stopAtPercent).toBe(80);
    expect(customGate?.everyTurns).toBe(3);

    const origFetch = globalThis.fetch;
    let seenHeaders: Headers | undefined;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      seenHeaders = new Headers(init?.headers);
      return new Response(
        JSON.stringify({
          usage: {
            rolling: { status: "ok", percent: 42, resetsAt: "2026-11-19T15:00:00Z" },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    try {
      await withEnv({ OPENCODE_ORG_ID: "org-123" }, async () => {
        const reading = await customGate!.read();
        expect("windows" in reading).toBe(true);
        expect(seenHeaders?.get("authorization")).toBe("Bearer test-key");
        expect(seenHeaders?.get("x-opencode-org-id")).toBe("org-123");
      });
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("runCli passes quota gate to run and resume", async () => {
    const { base, state, proj } = setup();
    writeFileSync(
      join(base, "config.json"),
      JSON.stringify({
        providers: { "opencode-go": { apiKey: "test-go-key" } },
        quota: { stopAtPercent: 90, everyTurns: 1 },
      }),
      "utf8",
    );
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
      await withEnv({ OPENCODE_GO_API_KEY: undefined, [USER_CONFIG_ENV]: undefined }, async () => {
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
});
