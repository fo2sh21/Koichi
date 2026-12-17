import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeCalibratedProfile } from "../src/calibrate/profile-store.ts";
import { mergeConfigs, readConfigFile } from "../src/config/operator.ts";
import { APP_DIR, USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import type { GraphManifestSpec } from "../src/graph/nodes.ts";
import { ANTHROPIC, DEEPSEEK, OPENCODE_GO } from "../src/providers/profiles.ts";
import { runCli } from "../src/runtime/cli.ts";
import { liveModel } from "../src/runtime/live-model.ts";
import { loadCliOperatorConfig, trustCliProject } from "../src/runtime/operator-setup.ts";
import { quotaChain } from "../src/runtime/quota-gate.ts";
import { withModelWindow } from "./model-window-helper.ts";

const ENV_KEYS = [
  "OPENCODE_GO_API_KEY",
  "OPENCODE_GO_MODEL",
  "OPENCODE_GO_BASE_URL",
  "OPENCODE_GO_API_BASE",
  "DEEPSEEK_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENROUTER_API_KEY",
  USER_CONFIG_ENV,
] as const;

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lma-primary-provider-"));
  dirs.push(dir);
  return dir;
}

function withCleanEnv<T>(fn: () => Promise<T> | T): Promise<T> | T {
  const saved: Record<string, string | undefined> = {};
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  const restore = () => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  try {
    const res = fn();
    if (res && typeof (res as Promise<T>).then === "function") return (res as Promise<T>).finally(restore);
    restore();
    return res;
  } catch (e) {
    restore();
    throw e;
  }
}

function setupCliDirs(userConfig?: Record<string, unknown>, projectConfig?: Record<string, unknown>) {
  const base = freshDir();
  const stateDir = join(base, "state");
  const projectRoot = join(base, "proj");
  const dbPath = join(stateDir, "harness.db");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  if (userConfig !== undefined) writeFileSync(join(base, "config.json"), JSON.stringify(userConfig), "utf8");
  if (projectConfig !== undefined) {
    mkdirSync(join(projectRoot, APP_DIR), { recursive: true });
    writeFileSync(join(projectRoot, APP_DIR, "config.json"), JSON.stringify(projectConfig), "utf8");
    trustCliProject(stateDir, projectRoot);
  }
  const manifest: GraphManifestSpec = {
    id: "primary-provider-test",
    version: "1.0.0",
    tier: "direct",
    entryNodeId: "loop-1",
    nodes: [
      {
        id: "loop-1",
        kind: "loop",
        declaredEffectClass: "read",
        maxIterations: 3,
        terminationCondition: { op: "eq", path: "done", value: true },
      },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "loop-1", to: "stop-1" }],
  };
  const manifestPath = join(base, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify(manifest), "utf8");
  return { base, stateDir, projectRoot, dbPath, manifestPath };
}

function anthropicDoneSse(text: string): Response {
  const sse = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m1", model: "claude-sonnet-5-5", usage: { input_tokens: 10, output_tokens: 5 } } })}\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })}\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } })}\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n`,
  ].join("\n");
  return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function openAiSse(delta: Record<string, unknown>, finishReason: string): Response {
  return new Response(
    `data: ${JSON.stringify({ choices: [{ delta, finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`,
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

describe("primary provider selection", () => {
  test("default with no flag or config stays opencode-go and returns {} without a key", () => {
    withCleanEnv(() => {
      expect(liveModel()).toEqual({});
      expect(liveModel({ anthropic: { apiKey: "ant-key" } })).toEqual({});
      const got = liveModel({ "opencode-go": { apiKey: "go-key" } });
      expect(got.profile).toEqual(withModelWindow(OPENCODE_GO));
      expect(got.provider?.id).toBe("opencode-go");
    });
  });

  test("config provider gives Anthropic profile and --provider overrides config", async () => {
    await withCleanEnv(async () => {
      const { stateDir, projectRoot, dbPath, manifestPath } = setupCliDirs({
        quota: { enabled: false },
        provider: "anthropic",
        providers: {
          anthropic: { apiKey: "ant-key", baseUrl: "http://127.0.0.1:19991/v1" },
          deepseek: { apiKey: "ds-key", baseUrl: "http://127.0.0.1:19992/v1" },
        },
      });
      const op = loadCliOperatorConfig(stateDir, projectRoot, defaultCatalog().knownTools);
      expect(op.provider).toBe("anthropic");
      const fromConfig = liveModel(op.providers, op.fallback, undefined, op.provider);
      expect(fromConfig.profile).toEqual(withModelWindow(ANTHROPIC));
      expect(fromConfig.provider?.id).toBe("anthropic");

      const seenUrls: string[] = [];
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request) => {
        seenUrls.push(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        return openAiSse({ content: "ok" }, "stop");
      }) as typeof fetch;

      try {
        const res = await runCli([
          "run",
          manifestPath,
          "--run-id",
          "override-1",
          "--provider",
          "deepseek",
          "--state-dir",
          stateDir,
          "--project-root",
          projectRoot,
          "--db",
          dbPath,
        ]);
        expect(res.exitCode).toBe(0);
        expect(seenUrls).toEqual(["http://127.0.0.1:19992/v1/chat/completions"]);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  test("spec with pinned model sets returned model and calibration model", () => {
    withCleanEnv(() => {
      const { stateDir } = setupCliDirs();
      writeCalibratedProfile(stateDir, "deepseek", "deepseek-pro", {
        baseUrl: DEEPSEEK.baseUrl,
        probedAt: "2026-11-20T09:00:00.000Z",
        fields: { streaming: false },
        observed: {},
        results: {},
      });
      const warnings: string[] = [];
      const ant = liveModel(
        { anthropic: { apiKey: "ant-key", model: "other-model" } },
        [],
        undefined,
        "anthropic/claude-sonnet-5-5",
      );
      expect(ant.profile).toEqual(withModelWindow(ANTHROPIC, "claude-sonnet-5-5"));
      expect(ant.model).toBe("claude-sonnet-5-5");

      const ds = liveModel(
        { deepseek: { apiKey: "ds-key", model: "other-model" } },
        [],
        { stateDir, writeErr: (l) => warnings.push(l) },
        "deepseek/deepseek-pro",
      );
      expect(ds.model).toBe("deepseek-pro");
      expect(ds.profile?.streaming).toBe(false);
      expect(warnings).toEqual(["calibrated profile for deepseek/deepseek-pro from 2026-11-20T09:00:00.000Z"]);
    });
  });

  test("explicit choice without a key throws naming env var and returns exit 2 in CLI", async () => {
    await withCleanEnv(async () => {
      expect(() => liveModel(undefined, [], undefined, "anthropic")).toThrow("ANTHROPIC_API_KEY");
      expect(() => liveModel(undefined, [], undefined, "anthropic")).toThrow("providers.anthropic.apiKey");
      expect(() => liveModel(undefined, [], undefined, "opencode-go")).toThrow("OPENCODE_GO_API_KEY");

      const { stateDir, projectRoot, dbPath, manifestPath } = setupCliDirs({ quota: { enabled: false } });
      const runMissing = await runCli([
        "run", manifestPath, "--provider", "anthropic",
        "--state-dir", stateDir, "--project-root", projectRoot, "--db", dbPath,
      ]);
      expect(runMissing.exitCode).toBe(2);
      expect(String(runMissing.output)).toContain("ANTHROPIC_API_KEY");
      expect(String(runMissing.output)).toContain("providers.anthropic.apiKey");

      const cfgMissing = setupCliDirs({ quota: { enabled: false }, provider: "anthropic" });
      const resumeMissing = await runCli([
        "resume", "any-run",
        "--state-dir", cfgMissing.stateDir, "--project-root", cfgMissing.projectRoot, "--db", cfgMissing.dbPath,
      ]);
      expect(resumeMissing.exitCode).toBe(2);
      expect(String(resumeMissing.output)).toContain("ANTHROPIC_API_KEY");
    });
  });

  test("unknown provider name fails in liveModel and exits 2 in CLI", async () => {
    await withCleanEnv(async () => {
      expect(() => liveModel(undefined, [], undefined, "nope")).toThrow('unknown provider "nope"');
      const { stateDir, projectRoot, dbPath, manifestPath } = setupCliDirs();
      const res = await runCli([
        "run", manifestPath, "--provider", "nope/m",
        "--state-dir", stateDir, "--project-root", projectRoot, "--db", dbPath,
      ]);
      expect(res.exitCode).toBe(2);
      expect(String(res.output)).toContain('unknown provider "nope"');
    });
  });

  test("quotaChain starts with the chosen primary and wires into CLI run", async () => {
    expect(quotaChain()).toEqual(["opencode-go"]);
    expect(quotaChain(["deepseek"])).toEqual(["opencode-go", "deepseek"]);
    expect(quotaChain(["deepseek/deepseek-pro", "openrouter"], "anthropic")).toEqual([
      "anthropic",
      "deepseek",
      "openrouter",
    ]);
    expect(quotaChain(["openrouter"], "anthropic/claude-sonnet-5-5")).toEqual(["anthropic", "openrouter"]);

    await withCleanEnv(async () => {
      const { stateDir, projectRoot, dbPath, manifestPath } = setupCliDirs({
        providers: {
          "opencode-go": { apiKey: "go-key" },
          deepseek: { apiKey: "ds-key", baseUrl: "http://127.0.0.1:19995/v1" },
        },
        quota: { minBalance: 5 },
      });
      const seenUrls: string[] = [];
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        seenUrls.push(url);
        if (url.includes("/user/balance")) {
          return new Response(
            JSON.stringify({ is_available: true, balance_infos: [{ currency: "USD", total_balance: "1.00" }] }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return openAiSse({ content: "unreachable" }, "stop");
      }) as typeof fetch;

      try {
        const res = await runCli([
          "run", manifestPath, "--run-id", "quota-primary", "--provider", "deepseek",
          "--state-dir", stateDir, "--project-root", projectRoot, "--db", dbPath,
        ]);
        expect(res.exitCode).toBe(0);
        expect((res.output as { status: string }).status).toBe("paused");
        expect(seenUrls).toEqual(["https://api.deepseek.com/user/balance"]);
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  test("operator config validates provider and overrides across layers", () => {
    const dir = freshDir();
    const badCases: unknown[] = [123, null, true, [], {}, "", "   "];
    for (let i = 0; i < badCases.length; i++) {
      const p = join(dir, `bad-${i}.json`);
      writeFileSync(p, JSON.stringify({ provider: badCases[i] }), "utf8");
      expect(() => readConfigFile(p)).toThrow("provider must be a non-empty string");
    }
    const okPath = join(dir, "ok.json");
    writeFileSync(okPath, JSON.stringify({ provider: "anthropic/claude-sonnet-5-5" }), "utf8");
    const parsed = readConfigFile(okPath);
    expect(parsed?.config.provider).toBe("anthropic/claude-sonnet-5-5");
    expect(parsed?.warnings).toEqual([]);

    expect(mergeConfigs({ provider: "deepseek" }, { provider: "anthropic" })).toEqual({ provider: "anthropic" });
    expect(mergeConfigs({ provider: "deepseek" }, {})).toEqual({ provider: "deepseek" });
  });

  test("resume warns once when primary differs from logged model.request provider, and not when it matches", async () => {
    await withCleanEnv(async () => {
      const { stateDir, projectRoot, dbPath, manifestPath } = setupCliDirs({
        quota: { enabled: false },
        providers: {
          "opencode-go": { apiKey: "go-key", baseUrl: "http://127.0.0.1:19993/v1" },
          anthropic: { apiKey: "ant-key", baseUrl: "http://127.0.0.1:19994/v1" },
        },
      });
      const origFetch = globalThis.fetch;
      const origErr = console.error;
      const stderrLines: string[] = [];
      let turn = 0;
      console.error = (...args: unknown[]) => {
        stderrLines.push(args.map(String).join(" "));
      };
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        turn++;
        if (url.includes("19994")) return anthropicDoneSse("done");
        if (turn === 1) {
          return openAiSse(
            { tool_calls: [{ index: 0, id: "c1", function: { name: "ask_user", arguments: '{"question":"q?"}' } }] },
            "tool_calls",
          );
        }
        return openAiSse({ content: "done" }, "stop");
      }) as typeof fetch;

      try {
        const pausedSame = await runCli([
          "run", manifestPath, "--run-id", "same-run", "--state-dir", stateDir, "--project-root", projectRoot, "--db", dbPath,
        ]);
        expect(pausedSame.exitCode).toBe(0);
        stderrLines.length = 0;
        const resumedSame = await runCli([
          "resume", "same-run", "--answer", "yes", "--provider", "opencode-go",
          "--state-dir", stateDir, "--project-root", projectRoot, "--db", dbPath,
        ]);
        expect(resumedSame.exitCode).toBe(0);
        expect(stderrLines.some((l) => l.includes("switching provider mid-run"))).toBe(false);

        turn = 0;
        const pausedSwitch = await runCli([
          "run", manifestPath, "--run-id", "switch-run", "--state-dir", stateDir, "--project-root", projectRoot, "--db", dbPath,
        ]);
        expect(pausedSwitch.exitCode).toBe(0);
        stderrLines.length = 0;
        const resumedSwitch = await runCli([
          "resume", "switch-run", "--answer", "yes", "--provider", "anthropic/claude-sonnet-5-5",
          "--state-dir", stateDir, "--project-root", projectRoot, "--db", dbPath,
        ]);
        expect(resumedSwitch.exitCode).toBe(0);
        expect((resumedSwitch.output as { status: string }).status).toBe("succeeded");
        const switchWarnings = stderrLines.filter((l) => l.includes("switching provider mid-run"));
        expect(switchWarnings).toHaveLength(1);
        expect(switchWarnings[0]).toContain("anthropic");
        expect(switchWarnings[0]).toContain("opencode-go");

        const db = openLog(dbPath);
        try {
          startRun(db, "no-req-run", { tier: "direct", profile: "coding" });
          appendEvent(db, "no-req-run", "run.paused", { reason: "ask_user" }, { actor: "kernel" });
        } finally {
          db.close();
        }
        stderrLines.length = 0;
        try {
          await runCli([
            "resume", "no-req-run", "--provider", "anthropic",
            "--state-dir", stateDir, "--project-root", projectRoot, "--db", dbPath,
          ]);
        } catch {}
        expect(stderrLines.some((l) => l.includes("switching provider mid-run"))).toBe(false);
      } finally {
        globalThis.fetch = origFetch;
        console.error = origErr;
      }
    });
  });

  test("run usage mentions --provider", async () => {
    await expect(runCli(["run"])).rejects.toThrow("--provider");
  });
});
