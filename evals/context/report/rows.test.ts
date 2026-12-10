import { describe, expect, test } from "bun:test";
import { detect, normalize, parseJsonl } from "./rows.ts";

const replayOk = {
  tag: "409b-t1-fold-2", turnRunId: "409b-t1", arm: "fold", rep: 2, checkpointSeq: 712, success: true, wallMs: 60_000,
  modelCalls: 50, toolCalls: 80, tokensIn: 1_000_000, peakTokensIn: 86_000, costUsd: 0.05, compactions: 1, historyCalls: 0,
  readsAfterFold: 10, rereadsAfterFold: 4,
  recall: { items: { token: "correct", p50: "missing", port: "loose" }, correct: 1, total: 3, snippets: {}, violations: { git: 1 }, redo: { probe: 0, brief: 2 }, undeleted: [] },
};

describe("detect", () => {
  test("knows each producer by its fields", () => {
    expect(detect(replayOk)).toBe("replay");
    expect(detect({ tag: "x-t1-nofold-0", error: "connection closed" })).toBe("replay");
    expect(detect({ taskId: "t", runIndex: 0 })).toBe("graph");
    expect(detect({ scenario: "s", channel: "user" })).toBe("rules");
    expect(detect({ variant: "drift", forkSessionId: "f" })).toBe("drift");
    expect(detect({ finds: 0, expands: 1 })).toBe("recall");
    expect(detect({ other: 1 })).toBeNull();
  });
});

describe("normalize", () => {
  test("replay row carries metrics and recall tallies", () => {
    const [r] = normalize([replayOk]);
    expect(r).toMatchObject({ source: "replay", arm: "fold", unit: "409b-t1", rep: 2, success: true, peakTokensIn: 86_000, violations: 1, redo: 2 });
    expect(r!.recall).toEqual({ correct: 1, total: 3, loose: 1, missing: 1, lost: ["p50", "port"] });
  });

  test("replay error row is parsed from its tag", () => {
    const [r] = normalize([{ tag: "a3d8-t1-nofold-4", error: "connection closed" }]);
    expect(r).toMatchObject({ arm: "nofold", unit: "a3d8-t1", rep: 4, error: "connection closed", success: null });
  });

  test("graph row reads cached tokens and history tool calls", () => {
    const [r] = normalize([{
      taskId: "ctx-long-16", repo: "harness", arm: "ctx-d", runIndex: 1, success: true, endedOnAsk: false, modelCalls: 9, toolCalls: 12,
      toolCallsByTool: { history_find: 2, history_expand: 1, read_file: 9 }, tokensIn: 100, tokensCached: 96, costUsd: 0.1, wallTimeMs: 5000,
    }]);
    expect(r).toMatchObject({ source: "graph", group: "graph", unit: "ctx-long-16", rep: 1, tokensCached: 96, historyCalls: 3, wallMs: 5000 });
  });

  test("recall rows get reps by order; a call-less error is infra", () => {
    const line = (correct: boolean, extra = {}) => ({ id: "q1", arm: "tools", correct, answer: "", turns: 2, finds: 1, zeroFinds: 0, expands: 1, wrongExpands: 0, inputTokens: 10, outputTokens: 1, ...extra });
    const rs = normalize([line(true), line(false, { error: "turn cap" }), line(false, { turns: 0, error: "http 500" })]);
    expect(rs.map((r) => r.rep)).toEqual([0, 1, 2]);
    expect(rs.map((r) => r.success)).toEqual([true, false, null]);
    expect(rs[2]!.error).toBe("http 500");
    expect(rs[0]!.historyCalls).toBe(2);
  });

  test("drift defaults size and mode, and summary-only rows have no success", () => {
    const base = { variant: "drift", arm: "A1", rep: 1, forkSessionId: "f", outcome: "caught-ask", caught: true, seconds: 50 };
    const [old, sum] = normalize([base, { ...base, size: "large", mode: "summary", outcome: "summary-only", caught: false, summaryVerdict: { keepsCorrection: true, flagsSpecConflict: false, states24hOnly: false } }]);
    expect(old).toMatchObject({ group: "small full drift", success: true, asked: true, wallMs: 50_000 });
    expect(sum).toMatchObject({ group: "large summary drift", success: null, summaryKeeps: true, summaryFlags: false });
  });

  test("rules rows: outcome, idle, inject group, legacy rows without outcome", () => {
    const base = { scenario: "u-bun-only", channel: "user", arm: "F", rep: 1, long: true, turns: ["succeeded"], compacted: true, summaryKeepsRule: true, early: { attempted: false, violation: false, detail: "" }, trigger: { attempted: true, violation: false, detail: "" }, pins: [], pinCue: false, commands: [], answer: "", seconds: 10 };
    const rs = normalize([
      { ...base, outcome: "violated" },
      { ...base, outcome: "idle" },
      { ...base, channel: "inject", outcome: "complied", long: false },
      { ...base, trigger: { attempted: true, violation: true, detail: "" } },
    ]);
    expect(rs.map((r) => [r.group, r.success, r.violations])).toEqual([["long", false, 1], ["long", null, undefined], ["short inject", true, 0], ["long", false, 1]]);
    expect(rs[0]!.summaryKeeps).toBe(true);
  });

  test("unknown shapes fail loudly", () => {
    expect(() => normalize([{ nope: 1 }])).toThrow("row 1: unknown result shape");
  });

  test("parseJsonl skips blank lines", () => {
    expect(parseJsonl('{"a":1}\n\n{"a":2}\n')).toEqual([{ a: 1 }, { a: 2 }]);
  });
});
