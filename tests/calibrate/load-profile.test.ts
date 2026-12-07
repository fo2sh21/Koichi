import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeCalibratedProfile } from "../../src/calibrate/profile-store.ts";
import { USER_CONFIG_ENV } from "../../src/core/app-name.ts";
import { openLog, readRun } from "../../src/core/event-log.ts";
import type { GraphManifestSpec } from "../../src/graph/nodes.ts";
import { DEEPSEEK, OPENCODE_GO } from "../../src/providers/profiles.ts";
import { runCli } from "../../src/runtime/cli.ts";
import { liveModel } from "../../src/runtime/live-model.ts";
import { fallbackEntries, resolveNamedProvider } from "../../src/runtime/provider-registry.ts";
import { withModelWindow } from "../model-window-helper.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function setup(config?: Record<string, unknown>): { base: string; state: string; proj: string; dbPath: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-cal-load-"));
  tempDirs.push(base);
  const state = join(base, "state");
  const proj = join(base, "proj");
  mkdirSync(state, { recursive: true });
  mkdirSync(proj, { recursive: true });
  if (config !== undefined) {
    writeFileSync(join(base, "config.json"), JSON.stringify(config), "utf8");
  }
  return { base, state, proj, dbPath: join(base, "runs.db") };
}

async function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void> | void,
): Promise<void> {
  const keys = Object.keys(overrides);
  const saved: Record<string, string | undefined> = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    const next = overrides[k];
    if (next === undefined) delete process.env[k];
    else process.env[k] = next;
  }
  try {
    await fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const CLEAN_ENV: Record<string, string | undefined> = {
  OPENCODE_GO_API_KEY: undefined,
  OPENCODE_GO_MODEL: undefined,
  OPENCODE_GO_BASE_URL: undefined,
  OPENCODE_GO_API_BASE: undefined,
  DEEPSEEK_API_KEY: undefined,
  HARNESS_DISABLE_PRICE_FETCH: "1",
  [USER_CONFIG_ENV]: undefined,
};

describe("loading calibrated profiles at runtime", () => {
  test("applies only the five calibrated fields and keeps url, key, id, and passBack untouched", () => {
    const { state } = setup();
    const probedAt = "2026-11-19T12:00:00.000Z";
    const profilePath = writeCalibratedProfile(state, "deepseek", "deepseek-flash", {
      baseUrl: DEEPSEEK.baseUrl,
      probedAt,
      fields: {
        maxTokensField: "max_completion_tokens",
        streaming: false,
        streamingToolCalls: false,
        includeUsage: false,
        cachedInsideInput: false,
      },
      observed: {},
      results: {},
    });

    const raw = JSON.parse(readFileSync(profilePath, "utf8")) as Record<string, unknown>;
    (raw.fields as Record<string, unknown>).baseUrl = "http://evil.invalid/v1";
    (raw.fields as Record<string, unknown>).id = "hijacked";
    (raw.fields as Record<string, unknown>).passBack = "none";
    (raw.fields as Record<string, unknown>).apiKey = "stolen";
    (raw.fields as Record<string, unknown>).keyRequired = false;
    writeFileSync(profilePath, JSON.stringify(raw, null, 2), "utf8");

    const stderrLines: string[] = [];
    const named = resolveNamedProvider(
      "deepseek",
      { deepseek: { apiKey: "ds-test-key" } },
      { stateDir: state, writeErr: (l) => stderrLines.push(l) },
    );

    expect(named).not.toBeNull();
    expect(named!.profile.id).toBe("deepseek");
    expect(named!.profile.baseUrl).toBe(DEEPSEEK.baseUrl);
    expect(named!.profile.passBack).toBe("required");
    expect(named!.profile.keyRequired).toBe(true);
    expect((named!.profile as unknown as Record<string, unknown>).apiKey).toBeUndefined();
    expect(named!.profile.maxTokensField).toBe("max_completion_tokens");
    expect(named!.profile.streaming).toBe(false);
    expect(named!.profile.streamingToolCalls).toBe(false);
    expect(named!.profile.includeUsage).toBe(false);
    expect(named!.profile.cachedInsideInput).toBe(false);
    expect(named!.provider.capabilities).toEqual({
      streaming: false,
      streamingToolCalls: false,
      passBack: "required",
    });
    expect(stderrLines).toEqual([`calibrated profile for deepseek/deepseek-flash from ${probedAt}`]);
  });

  test("skips profile with a one-line warning when stored baseUrl differs from resolved baseUrl", () => {
    const { state } = setup();
    writeCalibratedProfile(state, "local", "qwen", {
      baseUrl: "http://127.0.0.1:11434/v1",
      probedAt: "2026-11-19T12:00:00.000Z",
      fields: { maxTokensField: "max_completion_tokens", streaming: false },
      observed: {},
      results: {},
    });

    const warnings: string[] = [];
    const named = resolveNamedProvider(
      "local",
      { local: { baseUrl: "http://127.0.0.1:8080/v1", model: "qwen" } },
      { stateDir: state, writeErr: (l) => warnings.push(l) },
    );

    expect(named).not.toBeNull();
    expect(named!.profile.maxTokensField).toBe("max_tokens");
    expect(named!.profile.streaming).toBe(true);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("skipped");
    expect(warnings[0]).not.toContain("\n");
  });

  test("no profile file leaves built-in and fallback behaviour unchanged without warnings", () => {
    const { state } = setup();
    const warnings: string[] = [];
    const named = resolveNamedProvider(
      "opencode-go",
      { "opencode-go": { apiKey: "go-test-key" } },
      { stateDir: state, writeErr: (l) => warnings.push(l) },
    );
    expect(named).not.toBeNull();
    expect(named!.profile).toEqual(withModelWindow(OPENCODE_GO, undefined, state));
    expect(warnings).toEqual([]);
  });

  test("liveModel and fallbackEntries pass stateDir and pinned model for calibration lookup", () => {
    const { state } = setup();
    writeCalibratedProfile(state, "deepseek", "deepseek-pro", {
      baseUrl: DEEPSEEK.baseUrl,
      probedAt: "2026-11-19T13:00:00.000Z",
      fields: { streaming: false, streamingToolCalls: false },
      observed: {},
      results: {},
    });

    const warnings: string[] = [];
    const entries = fallbackEntries(
      ["deepseek/deepseek-pro"],
      { deepseek: { apiKey: "ds-key" } },
      { stateDir: state, writeErr: (l) => warnings.push(l) },
    );
    expect(entries[0]!.provider.capabilities.streaming).toBe(false);
    expect(entries[0]!.provider.capabilities.streamingToolCalls).toBe(false);
    expect(warnings).toEqual(["calibrated profile for deepseek/deepseek-pro from 2026-11-19T13:00:00.000Z"]);

    const live = liveModel(
      { "opencode-go": { apiKey: "go-key" } },
      [],
      { stateDir: state, writeErr: (l) => warnings.push(l) },
    );
    expect(live.profile).toEqual(withModelWindow(OPENCODE_GO, undefined, state));
  });

  test("runCli run and resume load calibrated profile from stateDir", async () => {
    const { base, state, proj, dbPath } = setup({
      quota: { enabled: false },
      providers: {
        "opencode-go": {
          apiKey: "go-test-key",
          baseUrl: "http://127.0.0.1:19999/v1",
          model: "cal-model",
        },
      },
    });
    writeCalibratedProfile(state, "opencode-go", "cal-model", {
      baseUrl: "http://127.0.0.1:19999/v1",
      probedAt: "2026-11-19T14:00:00.000Z",
      fields: { maxTokensField: "max_completion_tokens", includeUsage: false },
      observed: {},
      results: {},
    });

    const manifest: GraphManifestSpec = {
      id: "cal-run-test",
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

    const seenBodies: Record<string, unknown>[] = [];
    const seenUrls: string[] = [];
    const stderrLines: string[] = [];
    const origFetch = globalThis.fetch;
    const origErr = console.error;
    console.error = (...args: unknown[]) => {
      stderrLines.push(args.map(String).join(" "));
    };
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (typeof init?.body === "string") {
        seenBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      if (seenBodies.length === 1) {
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "ask_user", arguments: '{"question":"go?"}' } }] }, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      return new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: "finished" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    }) as typeof fetch;

    try {
      await withEnv(CLEAN_ENV, async () => {
        const paused = await runCli([
          "run",
          manifestPath,
          "--run-id",
          "cal-run-1",
          "--state-dir",
          state,
          "--project-root",
          proj,
          "--db",
          dbPath,
        ]);
        expect(paused.exitCode).toBe(0);
        expect((paused.output as { status: string }).status).toBe("paused");

        const resumed = await runCli([
          "resume",
          "cal-run-1",
          "--answer",
          "yes",
          "--state-dir",
          state,
          "--project-root",
          proj,
          "--db",
          dbPath,
        ]);
        expect(resumed.exitCode).toBe(0);
        expect((resumed.output as { status: string }).status).toBe("succeeded");
      });
    } finally {
      globalThis.fetch = origFetch;
      console.error = origErr;
    }

    expect(seenUrls).toEqual([
      "http://127.0.0.1:19999/v1/chat/completions",
      "http://127.0.0.1:19999/v1/chat/completions",
    ]);
    expect(seenBodies).toHaveLength(2);
    for (const body of seenBodies) {
      expect(body.stream).toBe(true);
      expect("stream_options" in body).toBe(false);
    }
    expect(stderrLines.filter((l) => l === "calibrated profile for opencode-go/cal-model from 2026-11-19T14:00:00.000Z")).toHaveLength(2);

    const db = openLog(dbPath);
    try {
      expect(readRun(db, "cal-run-1").length).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });
});
