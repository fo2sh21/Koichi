import type { Row } from "./rows.ts";
import { pairArms, summarizeArm, type ArmSummary, type Pairing } from "./summary.ts";

export function fmtNum(n: number | null, digits = 1): string | null {
  if (n === null) return null;
  return Number.isInteger(n) ? String(n) : n.toFixed(digits);
}

export function fmtTokens(n: number | null): string | null {
  if (n === null) return null;
  const a = Math.abs(n);
  if (a >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${(n / 1e3).toFixed(1)}k`;
  return n.toFixed(0);
}

const fmtUsd = (n: number | null) => (n === null ? null : `$${n.toFixed(3)}`);
const fmtMin = (ms: number | null) => (ms === null ? null : (ms / 60_000).toFixed(1));
const fmtPct = (n: number | null) => (n === null ? null : `${(n * 100).toFixed(0)}%`);

function entries(o: Record<string, number>, sep: string): string | null {
  const es = Object.entries(o).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return es.length === 0 ? null : es.map(([k, v]) => `${k}${sep}${v}`).join(", ");
}

function withRange(cell: string | null, r: [number, number] | null, f: (n: number) => string): string | null {
  if (cell === null || r === null || r[0] === r[1]) return cell;
  return `${cell} (${f(r[0])}–${f(r[1])})`;
}

type Column = [string, (s: ArmSummary) => string | null];

const COLUMNS: Column[] = [
  ["runs", (s) => String(s.runs)],
  ["errors", (s) => (s.errors ? String(s.errors) : null)],
  ["success", (s) => (s.graded ? `${s.successes}/${s.graded}` : null)],
  ["pass@3", (s) => (s.pass3 === null ? null : `${s.pass3.toFixed(2)} (${s.pass3Units} units${s.shortUnits ? `, ${s.shortUnits} under 3 reps` : ""})`)],
  ["cost/success", (s) => fmtUsd(s.costPerSuccess)],
  ["cost", (s) => fmtUsd(s.means.costUsd)],
  ["wall min", (s) => fmtMin(s.means.wallMs)],
  ["calls", (s) => withRange(fmtNum(s.means.modelCalls), s.ranges.modelCalls, (n) => String(n))],
  ["summary calls", (s) => fmtNum(s.means.summaryCalls)],
  ["tool calls", (s) => fmtNum(s.means.toolCalls)],
  ["input tokens", (s) => fmtTokens(s.means.tokensIn)],
  ["summary tokens in", (s) => fmtTokens(s.means.summaryTokensIn)],
  ["peak context", (s) => withRange(fmtTokens(s.means.peakTokensIn), s.ranges.peakTokensIn, (n) => fmtTokens(n)!)],
  ["cache hit", (s) => fmtPct(s.cacheHit)],
  ["compactions", (s) => fmtNum(s.means.compactions)],
  ["recall", (s) => (s.recallMean === null ? null : `${fmtNum(s.recallMean, 2)}/${s.recallTotal}`)],
  ["recall spread", (s) => entries(s.recallDist, " ×")],
  ["items lost", (s) => entries(s.recallLost, " ")],
  ["loose", (s) => (s.recallLoose ? String(s.recallLoose) : null)],
  ["runs violating", (s) => (s.violationRuns === null ? null : `${s.violationRuns}/${s.violationGraded}${s.violations !== s.violationRuns ? ` (${s.violations} events)` : ""}`)],
  ["redo", (s) => (s.redo === null ? null : String(s.redo))],
  ["history calls", (s) => fmtNum(s.means.historyCalls)],
  ["finds (empty)", (s) => (s.totals.finds === null ? null : `${s.totals.finds} (${s.totals.zeroFinds ?? 0})`)],
  ["expands (off-gold)", (s) => (s.totals.expands === null ? null : `${s.totals.expands} (${s.totals.wrongExpands ?? 0})`)],
  ["total calls", (s) => (s.totals.tokensOut === null ? null : String(s.totals.modelCalls))],
  ["total tokens in / out", (s) => (s.totals.tokensOut === null ? null : `${fmtTokens(s.totals.tokensIn)} / ${fmtTokens(s.totals.tokensOut)}`)],
  ["reads after fold", (s) => fmtNum(s.means.readsAfterFold)],
  ["re-reads", (s) => fmtNum(s.means.rereadsAfterFold)],
  ["asked", (s) => (s.asked === null ? null : String(s.asked))],
  ["summary keeps", (s) => s.summaryKeeps],
  ["summary flags", (s) => s.summaryFlags],
];

export function armTable(summaries: ArmSummary[]): string[] {
  const cols = COLUMNS.filter(([, f]) => summaries.some((s) => f(s) !== null));
  return [
    `| arm | ${cols.map(([h]) => h).join(" | ")} |`,
    `|---|${cols.map(() => "---|").join("")}`,
    ...summaries.map((s) => `| ${s.arm} | ${cols.map(([, f]) => f(s) ?? "–").join(" | ")} |`),
  ];
}

const SCALE: Record<string, (n: number) => string> = {
  success: (n) => n.toFixed(2),
  recall: (n) => n.toFixed(2),
  violations: (n) => n.toFixed(2),
  costUsd: (n) => n.toFixed(4),
  modelCalls: (n) => n.toFixed(1),
  toolCalls: (n) => n.toFixed(1),
  tokensIn: (n) => fmtTokens(n)!,
  wallMs: (n) => `${(n / 60_000).toFixed(1)} min`,
};

export function pairTable(p: Pairing): string[] {
  const head = `Paired ${p.b} − ${p.a}: ${p.pairs} pairs (unit, rep); unpaired dropped: ${p.a} ${p.droppedA}, ${p.b} ${p.droppedB}`;
  if (p.diffs.length === 0) return [head];
  return [
    head, "",
    "| metric | n | mean diff | 95% CI |",
    "|---|---|---|---|",
    ...p.diffs.map(({ metric, interval: i }) => {
      const f = SCALE[metric] ?? ((n: number) => n.toFixed(2));
      return `| ${metric} | ${i.n} | ${f(i.mean)} | [${f(i.lo)}, ${f(i.hi)}] |`;
    }),
  ];
}

export interface RenderOpts {
  arms?: string[];
  seed?: number;
  resamples?: number;
}

export const NOTES = [
  "Errors are infra failures (no result) and are left out of every denominator.",
  "success counts graded runs; idle rules runs and summary-only drift runs are not graded.",
  "cost/success = total cost of counted runs / successes. Other metric columns are means over runs that carry the field; – means the data has no such field.",
  "pass@3 is the unbiased estimate per unit (task, boundary or scenario), averaged over units with at least 3 graded reps.",
  "Intervals: paired bootstrap of the mean difference, percentile 95%, seeded. Runs pair by (unit, rep, order in file); pairs are resampled as independent.",
];

export function render(rows: Row[], opts: RenderOpts = {}): string {
  const out: string[] = [];
  const groups = [...new Set(rows.map((r) => `${r.source}\u0000${r.group}`))].sort();
  for (const g of groups) {
    const [source, group] = g.split("\u0000") as [string, string];
    const gr = rows.filter((r) => r.source === source && r.group === group);
    const present = [...new Set(gr.map((r) => r.arm))].sort();
    const arms = opts.arms ? opts.arms.filter((a) => present.includes(a)) : present;
    if (arms.length === 0) continue;
    out.push(`## ${source}: ${group}`, "", ...armTable(arms.map((a) => summarizeArm(a, gr.filter((r) => r.arm === a)))));
    for (const b of arms.slice(1)) {
      const p = pairArms(gr, arms[0]!, b, opts);
      if (p.pairs > 0) out.push("", ...pairTable(p));
    }
    out.push("");
  }
  out.push(...NOTES.map((n) => `- ${n}`));
  return out.join("\n");
}
