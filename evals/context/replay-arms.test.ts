import { describe, expect, test } from "bun:test";
import { REPLAY_ARMS, armSetup, parseArms } from "./replay-arms.ts";
import { effectiveCodeGraph, parseCodeGraph } from "../../src/config/code-graph-config.ts";

describe("replay-arms", () => {
  test("REPLAY_ARMS order", () => {
    expect([...REPLAY_ARMS]).toEqual(["nofold", "fold", "cards", "stale", "clean", "breaks", "gist", "trims", "best", "carry", "recall", "ranges", "listcheck", "ledger", "ledgerpin"]);
  });
  test("nofold setup", () => {
    expect(armSetup("nofold", "C:\\h\\x")).toEqual({
      env: {
        M6_EFFECTIVE_WINDOW: "1000000",
        BUN_OPTIONS: "--preload C:/h/x/evals/context/governor-preload.ts",
      },
      config: { codeGraph: { historyTools: false, ledger: false } },
    });
  });
  test("fold setup", () => {
    expect(armSetup("fold", "C:\\h\\x")).toEqual({ env: {}, config: { codeGraph: { historyTools: false, ledger: false } } });
  });
  test("recall setup turns on history and context tools", () => {
    const setup = armSetup("recall", "C:\\h\\x");
    expect(setup).toEqual({ env: {}, config: { codeGraph: { historyTools: true, contextTools: true, ledger: false } } });
    const warnings: string[] = [];
    const graph = effectiveCodeGraph(parseCodeGraph("arm", (setup.config as { codeGraph: unknown }).codeGraph, warnings), undefined);
    expect(warnings).toEqual([]);
    expect(graph.historyTools).toBe(true);
    expect(graph.contextTools).toBe(true);
  });
  test("cards setup", () => {
    expect(armSetup("cards", "C:\\h\\x")).toEqual({
      env: {},
      config: { codeGraph: { historyTools: true, contextTools: false, ledger: false } },
    });
  });
  test("stale setup", () => {
    expect(armSetup("stale", "C:\\h\\x")).toEqual({
      env: {},
      config: { codeGraph: { staleReads: true, historyTools: false, ledger: false } },
    });
  });
  test("clean setup", () => {
    expect(armSetup("clean", "C:\\h\\x")).toEqual({
      env: {},
      config: { codeGraph: { cleanFailures: true, historyTools: false, ledger: false } },
    });
  });
  test("breaks setup", () => {
    expect(armSetup("breaks", "C:\\h\\x")).toEqual({
      env: {},
      config: { codeGraph: { breakPoints: true, historyTools: false, ledger: false } },
    });
  });
  test("gist setup", () => {
    expect(armSetup("gist", "C:\\h\\x")).toEqual({
      env: {
        M6_GIST_CHECK: "1",
        BUN_OPTIONS: "--preload C:/h/x/evals/context/governor-preload.ts",
      },
      config: { codeGraph: { historyTools: false, ledger: false } },
    });
  });
  test("trims setup", () => {
    expect(armSetup("trims", "C:\\h\\x")).toEqual({
      env: {},
      config: { codeGraph: { staleReads: true, cleanFailures: true, breakPoints: true, historyTools: false, ledger: false } },
    });
  });
  test("best setup", () => {
    expect(armSetup("best", "C:\\h\\x")).toEqual({
      env: {
        M6_GIST_CHECK: "1",
        BUN_OPTIONS: "--preload C:/h/x/evals/context/governor-preload.ts",
      },
      config: { codeGraph: { staleReads: true, cleanFailures: true, breakPoints: true, historyTools: true, contextTools: false, ledger: false } },
    });
  });
  test("codeGraph flags round-trip through parse and effective", () => {
    const cases = [
      { arm: "cards" as const, flags: { historyTools: true } },
      { arm: "stale" as const, flags: { staleReads: true } },
      { arm: "clean" as const, flags: { cleanFailures: true } },
      { arm: "breaks" as const, flags: { breakPoints: true } },
      { arm: "trims" as const, flags: { staleReads: true, cleanFailures: true, breakPoints: true } },
      {
        arm: "best" as const,
        flags: { staleReads: true, cleanFailures: true, breakPoints: true, historyTools: true },
      },
    ];
    for (const c of cases) {
      const setup = armSetup(c.arm, "C:\\h\\x");
      const raw = (setup.config as { codeGraph: unknown }).codeGraph;
      const warnings: string[] = [];
      const parsed = parseCodeGraph("test", raw, warnings);
      expect(warnings).toEqual([]);
      const eff = effectiveCodeGraph(parsed, undefined);
      for (const [k, v] of Object.entries(c.flags)) {
        expect((eff as unknown as Record<string, unknown>)[k]).toBe(v);
      }
      expect(warnings).toEqual([]);
    }
  });
  test("gist/best env preload without effective window, others empty", () => {
    const preload = "--preload C:/h/x/evals/context/governor-preload.ts";
    for (const arm of ["gist", "best"] as const) {
      const setup = armSetup(arm, "C:\\h\\x");
      expect(setup.env["M6_GIST_CHECK"]).toBe("1");
      expect(setup.env["BUN_OPTIONS"]).toBe(preload);
      expect("M6_EFFECTIVE_WINDOW" in setup.env).toBe(false);
    }
    for (const arm of ["fold", "stale", "clean", "breaks", "trims"] as const) {
      expect(armSetup(arm, "C:\\h\\x").env).toEqual({});
    }
  });
  test("parseArms accepts, trims, rejects", () => {
    expect(parseArms("fold, stale,best")).toEqual(["fold", "stale", "best"]);
    expect(() => parseArms("fold,stal")).toThrow('unknown replay arm "stal"; known: nofold,fold,cards,stale,clean,breaks,gist,trims,best,carry');
    expect(() => parseArms("")).toThrow();
  });
  test("ledger arms keep the ledger on, with auto-pin only in ledgerpin", () => {
    const warnings: string[] = [];
    const graph = (arm: "ledger" | "ledgerpin") =>
      effectiveCodeGraph(parseCodeGraph("arm", (armSetup(arm, "C:\\h\\x").config as { codeGraph: unknown }).codeGraph, warnings), undefined);
    expect(graph("ledger").ledger).toBe(true);
    expect(graph("ledger").autoPin).toBeUndefined();
    expect(graph("ledgerpin").autoPin).toBe(true);
    expect(graph("ledgerpin").contextTools).toBe(true);
    expect(warnings).toEqual([]);
  });
  test("forced summaries give every arm the preload", () => {
    const saved = process.env["M6_COMPACT_TARGET_FRACTION"];
    process.env["M6_COMPACT_TARGET_FRACTION"] = "0.25";
    try {
      expect(armSetup("fold", "C:\\h\\x").env).toEqual({ BUN_OPTIONS: "--preload C:/h/x/evals/context/governor-preload.ts" });
    } finally {
      if (saved === undefined) delete process.env["M6_COMPACT_TARGET_FRACTION"];
      else process.env["M6_COMPACT_TARGET_FRACTION"] = saved;
    }
  });
});
