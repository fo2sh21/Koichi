import type { Row } from "./rows.ts";
import { bootstrapMean, mean, passAtK, type Interval } from "./stats.ts";

export const MEAN_FIELDS = ["costUsd", "wallMs", "modelCalls", "summaryCalls", "toolCalls", "tokensIn", "summaryTokensIn", "peakTokensIn", "compactions", "historyCalls", "readsAfterFold", "rereadsAfterFold"] as const;
export type MeanField = (typeof MEAN_FIELDS)[number];
export const TOTAL_FIELDS = ["modelCalls", "finds", "zeroFinds", "expands", "wrongExpands", "tokensIn", "tokensOut"] as const;
export type TotalField = (typeof TOTAL_FIELDS)[number];

export interface ArmSummary {
  arm: string;
  runs: number;
  errors: number;
  graded: number;
  successes: number;
  pass3: number | null;
  pass3Units: number;
  shortUnits: number;
  costPerSuccess: number | null;
  cacheHit: number | null;
  means: Record<MeanField, number | null>;
  ranges: Record<MeanField, [number, number] | null>;
  totals: Record<TotalField, number | null>;
  recallMean: number | null;
  recallTotal: number | null;
  recallDist: Record<string, number>;
  recallLost: Record<string, number>;
  recallLoose: number | null;
  violations: number | null;
  violationRuns: number | null;
  violationGraded: number | null;
  redo: number | null;
  asked: number | null;
  summaryKeeps: string | null;
  summaryFlags: string | null;
}

function defined<T>(xs: (T | undefined)[]): T[] {
  return xs.filter((x): x is T => x !== undefined);
}

function total(rows: Row[], f: (r: Row) => number | undefined): number | null {
  const xs = defined(rows.map(f));
  return xs.length === 0 ? null : xs.reduce((s, x) => s + x, 0);
}

function ratio(rows: Row[], f: (r: Row) => boolean | undefined): string | null {
  const xs = defined(rows.map(f));
  return xs.length === 0 ? null : `${xs.filter(Boolean).length}/${xs.length}`;
}

export function pass3(rows: Row[]): { value: number | null; units: number; short: number } {
  const byUnit = new Map<string, Row[]>();
  for (const r of rows) if (r.success !== null) byUnit.set(r.unit, [...(byUnit.get(r.unit) ?? []), r]);
  const vals: number[] = [];
  let short = 0;
  for (const rs of byUnit.values()) {
    const v = passAtK(rs.length, rs.filter((r) => r.success).length, 3);
    if (v === null) short++;
    else vals.push(v);
  }
  return { value: mean(vals), units: vals.length, short };
}

export function summarizeArm(arm: string, all: Row[]): ArmSummary {
  const rows = all.filter((r) => r.error === undefined);
  const graded = rows.filter((r) => r.success !== null);
  const successes = graded.filter((r) => r.success).length;
  const cost = total(rows, (r) => r.costUsd);
  const cached = rows.filter((r) => r.tokensCached !== undefined && r.tokensIn);
  const cachedIn = cached.reduce((s, r) => s + r.tokensIn!, 0);
  const recalled = defined(rows.map((r) => r.recall));
  const recallDist: Record<string, number> = {};
  const recallLost: Record<string, number> = {};
  for (const t of recalled) {
    const k = `${t.correct}/${t.total}`;
    recallDist[k] = (recallDist[k] ?? 0) + 1;
    for (const item of t.lost) recallLost[item] = (recallLost[item] ?? 0) + 1;
  }
  const p3 = pass3(graded);
  const means = Object.fromEntries(MEAN_FIELDS.map((f) => [f, mean(defined(rows.map((r) => r[f])))])) as Record<MeanField, number | null>;
  const ranges = Object.fromEntries(MEAN_FIELDS.map((f) => {
    const xs = defined(rows.map((r) => r[f]));
    return [f, xs.length ? [Math.min(...xs), Math.max(...xs)] : null];
  })) as Record<MeanField, [number, number] | null>;
  return {
    arm, runs: rows.length, errors: all.length - rows.length, graded: graded.length, successes,
    pass3: p3.value, pass3Units: p3.units, shortUnits: p3.short,
    costPerSuccess: cost === null || successes === 0 ? null : cost / successes,
    cacheHit: cachedIn === 0 ? null : cached.reduce((s, r) => s + r.tokensCached!, 0) / cachedIn,
    means, ranges,
    totals: Object.fromEntries(TOTAL_FIELDS.map((f) => [f, total(rows, (r) => r[f])])) as Record<TotalField, number | null>,
    recallMean: mean(recalled.map((t) => t.correct)),
    recallTotal: recalled.length ? Math.max(...recalled.map((t) => t.total)) : null,
    recallDist, recallLost,
    recallLoose: total(rows, (r) => r.recall?.loose),
    violations: total(rows, (r) => r.violations),
    violationRuns: total(rows, (r) => (r.violations === undefined ? undefined : r.violations > 0 ? 1 : 0)),
    violationGraded: total(rows, (r) => (r.violations === undefined ? undefined : 1)),
    redo: total(rows, (r) => r.redo),
    asked: total(rows, (r) => (r.asked === undefined ? undefined : r.asked ? 1 : 0)),
    summaryKeeps: ratio(rows, (r) => r.summaryKeeps),
    summaryFlags: ratio(rows, (r) => r.summaryFlags),
  };
}

export const PAIRED_METRICS: Record<string, (r: Row) => number | undefined> = {
  success: (r) => (r.success === null ? undefined : r.success ? 1 : 0),
  recall: (r) => r.recall?.correct,
  violations: (r) => r.violations,
  costUsd: (r) => r.costUsd,
  modelCalls: (r) => r.modelCalls,
  toolCalls: (r) => r.toolCalls,
  tokensIn: (r) => r.tokensIn,
  wallMs: (r) => r.wallMs,
};

export interface PairedDiff {
  metric: string;
  interval: Interval;
}

export interface Pairing {
  a: string;
  b: string;
  pairs: number;
  droppedA: number;
  droppedB: number;
  diffs: PairedDiff[];
}

function keyed(rows: Row[]): Map<string, Row> {
  const seen = new Map<string, number>();
  const out = new Map<string, Row>();
  for (const r of rows) {
    const base = `${r.unit}\u0000${r.rep}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    out.set(`${base}\u0000${n}`, r);
  }
  return out;
}

export function pairArms(rows: Row[], a: string, b: string, opts: { seed?: number; resamples?: number } = {}): Pairing {
  const ok = rows.filter((r) => r.error === undefined);
  const index = (arm: string) => keyed(ok.filter((r) => r.arm === arm));
  const ra = index(a);
  const rb = index(b);
  const keys = [...ra.keys()].filter((k) => rb.has(k)).sort();
  const diffs: PairedDiff[] = [];
  for (const [metric, f] of Object.entries(PAIRED_METRICS)) {
    const ds = defined(keys.map((k) => {
      const x = f(ra.get(k)!);
      const y = f(rb.get(k)!);
      return x === undefined || y === undefined ? undefined : y - x;
    }));
    const interval = bootstrapMean(ds, opts);
    if (interval) diffs.push({ metric, interval });
  }
  return { a, b, pairs: keys.length, droppedA: ra.size - keys.length, droppedB: rb.size - keys.length, diffs };
}
