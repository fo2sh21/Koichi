import { describe, expect, test } from "bun:test";
import type { Row } from "./rows.ts";
import { pairArms, pass3, summarizeArm } from "./summary.ts";

const row = (over: Partial<Row>): Row => ({ source: "replay", group: "replay", arm: "fold", unit: "b1", rep: 0, success: true, ...over });
const tally = (correct: number, lost: string[]) => ({ correct, total: 8, loose: 0, missing: lost.length, lost });

describe("summarizeArm", () => {
  const rows = [
    row({ rep: 0, costUsd: 0.04, wallMs: 600_000, modelCalls: 50, tokensIn: 100, recall: tally(5, ["p50", "err", "queue"]), violations: 0, redo: 1 }),
    row({ rep: 1, success: false, costUsd: 0.06, wallMs: 900_000, modelCalls: 70, tokensIn: 300, recall: tally(4, ["p50", "err", "queue", "beforeFix"]), violations: 1, redo: 0 }),
    row({ rep: 2, error: "connection closed", success: null }),
  ];
  const s = summarizeArm("fold", rows);

  test("errors leave the denominators", () => {
    expect([s.runs, s.errors, s.graded, s.successes]).toEqual([2, 1, 2, 1]);
  });

  test("cost per success divides total cost of counted runs by successes", () => {
    expect(s.costPerSuccess).toBeCloseTo(0.1);
    expect(summarizeArm("x", [row({ success: false, costUsd: 1 })]).costPerSuccess).toBeNull();
  });

  test("means use only rows that have the field", () => {
    expect(s.means.modelCalls).toBe(60);
    expect(s.means.wallMs).toBe(750_000);
    expect(s.means.peakTokensIn).toBeNull();
    expect(s.ranges.modelCalls).toEqual([50, 70]);
    expect(s.ranges.peakTokensIn).toBeNull();
    expect([s.totals.modelCalls, s.totals.tokensIn, s.totals.finds]).toEqual([120, 400, null]);
  });

  test("recall tallies and per-item loss", () => {
    expect(s.recallMean).toBe(4.5);
    expect(s.recallTotal).toBe(8);
    expect(s.recallDist).toEqual({ "5/8": 1, "4/8": 1 });
    expect(s.recallLost).toEqual({ p50: 2, err: 2, queue: 2, beforeFix: 1 });
    expect([s.violations, s.redo]).toEqual([1, 1]);
    const v = summarizeArm("f", [row({ violations: 3 }), row({ violations: 0 }), row({ violations: 1 })]);
    expect([v.violations, v.violationRuns, v.violationGraded]).toEqual([4, 2, 3]);
  });

  test("cache hit only where cached tokens exist", () => {
    expect(s.cacheHit).toBeNull();
    const g = summarizeArm("d", [row({ tokensIn: 100, tokensCached: 90 }), row({ tokensIn: 300, tokensCached: 270 }), row({ tokensIn: 1000 })]);
    expect(g.cacheHit).toBeCloseTo(0.9);
  });

  test("summary flags count only rows that carry them", () => {
    const d = summarizeArm("A1", [row({ success: null, summaryKeeps: true, summaryFlags: false }), row({ success: null, summaryKeeps: true, summaryFlags: true }), row({})]);
    expect([d.summaryKeeps, d.summaryFlags, d.graded]).toEqual(["2/2", "1/2", 1]);
  });
});

describe("pass3", () => {
  test("averages per unit and flags units under three reps", () => {
    const rs = [
      ...[true, false, false, false, false].map((success, rep) => row({ unit: "a", rep, success })),
      ...[true, true, true].map((success, rep) => row({ unit: "b", rep, success })),
      row({ unit: "c", success: true }),
    ];
    const p = pass3(rs);
    expect(p.value).toBeCloseTo((0.6 + 1) / 2);
    expect([p.units, p.short]).toEqual([2, 1]);
  });
});

describe("pairArms", () => {
  const rows = [
    row({ arm: "nofold", unit: "b1", rep: 0, success: true, modelCalls: 40 }),
    row({ arm: "fold", unit: "b1", rep: 0, success: true, modelCalls: 60 }),
    row({ arm: "nofold", unit: "b1", rep: 1, success: false, modelCalls: 50 }),
    row({ arm: "fold", unit: "b1", rep: 1, success: true, modelCalls: 70 }),
    row({ arm: "nofold", unit: "b2", rep: 0, success: true, modelCalls: 45 }),
    row({ arm: "fold", unit: "b2", rep: 0, error: "x", success: null }),
    row({ arm: "fold", unit: "b3", rep: 0, success: true, modelCalls: 45 }),
  ];
  const p = pairArms(rows, "nofold", "fold", { resamples: 500 });

  test("pairs on unit and rep and counts what was dropped", () => {
    expect([p.pairs, p.droppedA, p.droppedB]).toEqual([2, 1, 1]);
  });

  test("differences are b minus a with a seeded interval", () => {
    const calls = p.diffs.find((d) => d.metric === "modelCalls")!.interval;
    expect(calls).toEqual({ n: 2, mean: 20, lo: 20, hi: 20 });
    const ok = p.diffs.find((d) => d.metric === "success")!.interval;
    expect(ok.mean).toBe(0.5);
    expect(pairArms(rows, "nofold", "fold", { resamples: 500 })).toEqual(p);
    expect(p.diffs.some((d) => d.metric === "costUsd")).toBe(false);
  });

  test("repeated (unit, rep) rows pair in file order instead of overwriting", () => {
    const rounds = [
      row({ arm: "A1", rep: 1, modelCalls: 10 }), row({ arm: "A2", rep: 1, modelCalls: 11 }),
      row({ arm: "A1", rep: 1, modelCalls: 20 }), row({ arm: "A2", rep: 1, modelCalls: 23 }),
    ];
    const q = pairArms(rounds, "A1", "A2", { resamples: 200 });
    expect(q.pairs).toBe(2);
    expect(q.diffs.find((d) => d.metric === "modelCalls")!.interval.mean).toBe(2);
  });
});
