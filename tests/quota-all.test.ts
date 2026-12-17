import { defaultCatalog } from "../src/tools/catalog.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USER_CONFIG_ENV } from "../src/core/app-name.ts";
import { runCli } from "../src/runtime/cli.ts";
import { runQuotaCommand } from "../src/runtime/quota-cmd.ts";
import {
  DISPLAY_QUOTA_SOURCES,
  enabledDisplaySources,
  isDisplaySourceEnabled,
  restrictedWarningMessage,
  type DisplayQuotaSource,
} from "../src/runtime/quota/registry.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function setup(config?: Record<string, unknown>): { base: string; state: string; proj: string } {
  const base = mkdtempSync(join(tmpdir(), "lma-quota-all-"));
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

describe("display quota source registry and --all", () => {
  test("registry registers antigravity, claude, and copilot as restricted and codex as open display sources", () => {
    expect(DISPLAY_QUOTA_SOURCES.map((s) => ({ name: s.name, restricted: s.restricted }))).toEqual([
      { name: "antigravity", restricted: true },
      { name: "codex", restricted: false },
      { name: "claude", restricted: true },
      { name: "copilot", restricted: true },
    ]);
  });

  test("enabledDisplaySources passes merged quota config to each source read", async () => {
    let seenCfg: unknown;
    const fake: DisplayQuotaSource = {
      name: "fake-cfg",
      restricted: true,
      read: async (cfg) => {
        seenCfg = cfg;
        return { source: "fake-cfg", fetchedAtMs: 1, windows: [] };
      },
    };
    const cfg = { sources: { "fake-cfg": { enabled: true, token: "fixture-tok" } } };
    const sources = enabledDisplaySources(cfg, [fake], () => {});
    await sources[0]!.read();
    expect(seenCfg).toEqual(cfg);
  });

  test("isDisplaySourceEnabled requires enabled:true for restricted sources and defaults open sources on", () => {
    const restricted: DisplayQuotaSource = {
      name: "fake-restricted",
      restricted: true,
      read: async () => ({ source: "fake-restricted", fetchedAtMs: 1, windows: [] }),
    };
    const open: DisplayQuotaSource = {
      name: "fake-open",
      restricted: false,
      read: async () => ({ source: "fake-open", fetchedAtMs: 1, windows: [] }),
    };

    expect(isDisplaySourceEnabled(restricted, undefined)).toBe(false);
    expect(isDisplaySourceEnabled(restricted, { sources: {} })).toBe(false);
    expect(isDisplaySourceEnabled(restricted, { sources: { "fake-restricted": { enabled: false } } })).toBe(false);
    expect(isDisplaySourceEnabled(restricted, { sources: { "fake-restricted": { enabled: true } } })).toBe(true);

    expect(isDisplaySourceEnabled(open, undefined)).toBe(true);
    expect(isDisplaySourceEnabled(open, { sources: {} })).toBe(true);
    expect(isDisplaySourceEnabled(open, { sources: { "fake-open": { enabled: true } } })).toBe(true);
    expect(isDisplaySourceEnabled(open, { sources: { "fake-open": { enabled: false } } })).toBe(false);
  });

  test("restricted source warns on stderr once per process on first read", async () => {
    const emitted: string[] = [];
    let reads = 0;
    const fakeRestricted: DisplayQuotaSource = {
      name: "fake-warn-once",
      restricted: true,
      read: async () => {
        reads++;
        return {
          source: "fake-warn-once",
          fetchedAtMs: reads,
          windows: [{ id: "5h", percent: 12, resetsAt: null, limited: false, confidence: "reported" }],
        };
      },
    };
    const fakeOpen: DisplayQuotaSource = {
      name: "fake-open-no-warn",
      restricted: false,
      read: async () => ({
        source: "fake-open-no-warn",
        fetchedAtMs: 1,
        windows: [{ id: "primary", percent: 5, resetsAt: null, limited: false, confidence: "reported" }],
      }),
    };

    const sources = enabledDisplaySources(
      { sources: { "fake-warn-once": { enabled: true } } },
      [fakeRestricted, fakeOpen],
      (line) => emitted.push(line),
    );
    expect(sources.map((s) => s.provider)).toEqual(["fake-warn-once", "fake-open-no-warn"]);
    expect(emitted).toEqual([]);

    await sources[0]!.read();
    await sources[0]!.read();
    await sources[1]!.read();

    expect(reads).toBe(2);
    expect(emitted).toEqual([restrictedWarningMessage("fake-warn-once")]);
    expect(emitted[0]).toBe("fake-warn-once: unofficial endpoint; the vendor may reject or limit it.");
  });

  test("restricted source prints warning via console.error by default on first read", async () => {
    const fakeRestricted: DisplayQuotaSource = {
      name: "fake-stderr-default",
      restricted: true,
      read: async () => ({ source: "fake-stderr-default", fetchedAtMs: 1, windows: [] }),
    };
    const sources = enabledDisplaySources(
      { sources: { "fake-stderr-default": { enabled: true } } },
      [fakeRestricted],
    );

    const origError = console.error;
    const captured: string[] = [];
    console.error = (...args: unknown[]) => {
      captured.push(args.map(String).join(" "));
    };
    try {
      await sources[0]!.read();
      await sources[0]!.read();
    } finally {
      console.error = origError;
    }

    expect(captured).toEqual(["fake-stderr-default: unofficial endpoint; the vendor may reject or limit it."]);
  });

  test("without --all, display sources are omitted even when enabled in config", async () => {
    const { state, proj } = setup({
      quota: { sources: { "fake-sub": { enabled: true } } },
    });
    let called = false;
    const displaySources: DisplayQuotaSource[] = [
      {
        name: "fake-sub",
        restricted: true,
        read: async () => {
          called = true;
          return { source: "fake-sub", fetchedAtMs: 1, windows: [] };
        },
      },
    ];
    await withEnv(CLEAN_ENV, async () => {
      const res = await runQuotaCommand({ knownTools: defaultCatalog().knownTools, stateDir: state, projectRoot: proj, displaySources });
      expect(called).toBe(false);
      expect(res.exitCode).toBe(1);
      expect(res.output).toBe("no quota source configured");
    });
  });

  test("--all prints chain sources then each enabled display source with its own header", async () => {
    const { state, proj } = setup({
      fallback: ["deepseek/deepseek-flash"],
      providers: {
        "opencode-go": { apiKey: "go-key" },
        deepseek: { apiKey: "ds-key" },
      },
      quota: {
        sources: {
          "fake-sub": { enabled: true },
          "fake-disabled": { enabled: false },
          "fake-open-off": { enabled: false },
        },
      },
    });
    const emitted: string[] = [];
    const displaySources: DisplayQuotaSource[] = [
      {
        name: "fake-sub",
        restricted: true,
        read: async () => ({
          source: "fake-sub",
          fetchedAtMs: 10,
          windows: [{ id: "5h", percent: 30, resetsAt: "2026-11-19T18:00:00Z", limited: false, confidence: "reported" }],
        }),
      },
      {
        name: "fake-disabled",
        restricted: true,
        read: async () => ({
          source: "fake-disabled",
          fetchedAtMs: 11,
          windows: [{ id: "5h", percent: 99, resetsAt: null, limited: true, confidence: "reported" }],
        }),
      },
      {
        name: "fake-open-on",
        restricted: false,
        read: async () => ({
          source: "fake-open-on",
          fetchedAtMs: 12,
          windows: [{ id: "primary", percent: 45, resetsAt: null, limited: false, confidence: "reported" }],
        }),
      },
      {
        name: "fake-open-off",
        restricted: false,
        read: async () => ({
          source: "fake-open-off",
          fetchedAtMs: 13,
          windows: [],
        }),
      },
    ];

    await withEnv(CLEAN_ENV, async () => {
      const res = await runQuotaCommand(
        { knownTools: defaultCatalog().knownTools,
          stateDir: state,
          projectRoot: proj,
          all: true,
          displaySources,
          emitWarning: (line) => emitted.push(line),
        },
        async (source) => {
          if (source.provider === "opencode-go") {
            return {
              source: "opencode-go",
              fetchedAtMs: 1,
              windows: [{ id: "rolling", percent: 10, resetsAt: null, limited: false, confidence: "reported" }],
            };
          }
          if (source.provider === "deepseek") {
            return {
              source: "deepseek",
              fetchedAtMs: 2,
              windows: [],
              balances: [{ currency: "USD", amount: 8.5, available: true }],
            };
          }
          return source.read();
        },
      );
      expect(res.exitCode).toBe(0);
      expect(res.output).toBe(
        [
          "opencode-go",
          "rolling   10%",
          "deepseek",
          "balance  8.50 USD",
          "fake-sub",
          "5h        30%  resets 2026-11-19T18:00:00Z",
          "fake-open-on",
          "primary   45%",
        ].join("\n"),
      );
      expect(emitted).toEqual(["fake-sub: unofficial endpoint; the vendor may reject or limit it."]);
    });
  });

  test("--all prints display source auth hint and works without chain sources", async () => {
    const { base, state, proj } = setup({
      quota: { sources: { "fake-auth": { enabled: true }, codex: { enabled: false } } },
    });
    const displaySources: DisplayQuotaSource[] = [
      {
        name: "fake-auth",
        restricted: true,
        read: async () => ({
          source: "fake-auth",
          fetchedAtMs: 1,
          error: { kind: "auth", hint: "sign in with fake again" },
        }),
      },
    ];
    await withEnv(CLEAN_ENV, async () => {
      const res = await runQuotaCommand({ knownTools: defaultCatalog().knownTools,
        stateDir: state,
        projectRoot: proj,
        all: true,
        displaySources,
        emitWarning: () => {},
      });
      expect(res.exitCode).toBe(1);
      expect(res.output).toBe(["fake-auth", "auth  sign in with fake again"].join("\n"));

      const cliRes = await runCli([
        "quota",
        "--all",
        "--state-dir",
        state,
        "--project-root",
        proj,
        "--db",
        join(base, "runs.db"),
      ]);
      expect(cliRes.exitCode).toBe(1);
      expect(cliRes.output).toBe("no quota source configured");
    });
  });
});
