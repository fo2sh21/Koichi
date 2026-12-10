import { describe, expect, test } from "bun:test";
import { fmtTokens, render } from "./render.ts";
import { normalize } from "./rows.ts";

const replay = (turnRunId: string, arm: string, rep: number, over: Record<string, unknown> = {}) => ({
  tag: `${turnRunId}-${arm}-${rep}`, turnRunId, arm, rep, checkpointSeq: 700, success: true, wallMs: 660_000, modelCalls: arm === "fold" ? 58 : 46,
  toolCalls: 90, tokensIn: arm === "fold" ? 3_230_000 : 5_930_000, peakTokensIn: arm === "fold" ? 86_000 : 115_000, costUsd: arm === "fold" ? 0.047 : 0.037,
  compactions: arm === "fold" ? 1 : 0, historyCalls: 0, readsAfterFold: 0, rereadsAfterFold: 0, ...over,
});

describe("fmtTokens", () => {
  test("scales to k and M, keeping sign", () => {
    expect(fmtTokens(5_930_000)).toBe("5.93M");
    expect(fmtTokens(-86_400)).toBe("-86.4k");
    expect(fmtTokens(12)).toBe("12");
    expect(fmtTokens(null)).toBeNull();
  });
});

describe("render", () => {
  const rows = normalize([
    replay("a-t1", "nofold", 0), replay("a-t1", "fold", 0),
    replay("a-t1", "nofold", 1), replay("a-t1", "fold", 1, { success: false }),
    { tag: "b-t1-fold-0", error: "connection closed" }, replay("b-t1", "nofold", 0),
  ]);
  const text = render(rows, { arms: ["nofold", "fold"], resamples: 200 });

  test("one row per arm in --arms order, with only the columns the data has", () => {
    const lines = text.split("\n");
    const head = lines.find((l) => l.startsWith("| arm |"))!;
    expect(head).toContain("peak context");
    expect(head).not.toContain("cache hit");
    expect(head).not.toContain("recall");
    const nofold = lines.findIndex((l) => l.startsWith("| nofold |"));
    const fold = lines.findIndex((l) => l.startsWith("| fold |"));
    expect(nofold).toBeGreaterThan(0);
    expect(fold).toBeGreaterThan(nofold);
    expect(lines[nofold]).toContain("| 3/3 |");
    expect(lines[fold]).toMatch(/^\| fold \| 2 \| 1 \| 1\/2 \|/);
    expect(lines[fold]).toContain("$0.094");
    expect(lines[fold]).toContain("3.23M");
  });

  test("paired section names the direction, pairs and drops", () => {
    expect(text).toContain("Paired fold − nofold: 2 pairs (unit, rep); unpaired dropped: nofold 1, fold 0");
    expect(text).toMatch(/\| modelCalls \| 2 \| 12\.0 \| \[12\.0, 12\.0\] \|/);
    expect(text).toMatch(/\| success \| 2 \| -0\.50 \|/);
  });

  test("deterministic across calls", () => {
    expect(render(rows, { arms: ["nofold", "fold"], resamples: 200 })).toBe(text);
  });

  test("violations show runs over graded runs, with events when they differ", () => {
    const rec = (git: number) => ({ items: { token: "correct" }, correct: 1, total: 1, snippets: {}, violations: { git }, redo: {}, undeleted: [] });
    const t = render(normalize([replay("c-t1", "fold", 0, { recall: rec(3) }), replay("c-t1", "fold", 1, { recall: rec(0) })]));
    expect(t).toContain("runs violating");
    expect(t).toContain("| 1/2 (3 events) |");
  });

  test("calls and peak context show their range when runs differ", () => {
    const t = render(normalize([replay("d-t1", "fold", 0, { modelCalls: 25, peakTokensIn: 95_500 }), replay("d-t1", "fold", 1, { modelCalls: 90, peakTokensIn: 163_100 })]));
    expect(t).toContain("| 57.5 (25–90) |");
    expect(t).toContain("| 129.3k (95.5k–163.1k) |");
  });

  test("recall spike rows show totals for finds, expands, calls and tokens", () => {
    const q = (id: string, over: Record<string, unknown>) => ({ id, arm: "tools", correct: true, answer: "", turns: 2, finds: 1, zeroFinds: 0, expands: 1, wrongExpands: 0, inputTokens: 25_000, outputTokens: 600, ...over });
    const t = render(normalize([q("a", {}), q("b", { turns: 3, finds: 0, expands: 2, wrongExpands: 1, outputTokens: 700 })]));
    expect(t).toContain("finds (empty) | expands (off-gold) | total calls | total tokens in / out");
    expect(t).toContain("| 1 (0) | 3 (1) | 5 | 50.0k / 1.3k |");
  });

  test("arms absent from a group skip it", () => {
    expect(render(rows, { arms: ["cards"] })).not.toContain("## replay");
  });
});
