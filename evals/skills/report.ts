import { readFileSync } from "node:fs";
import { isProviderFailure } from "./plan.ts";
import { parseRunLines, type RunLine } from "./runtime.ts";

export const HINT_RULE =
  "hint on only if right-first is at least 25 points higher and needless openings rise at most 5 points";

export interface ArmStats {
  runs: number;
  passes: number;
  passRate: number;
  tokens: number;
  costUsd: number | null;
}

export interface Row1TaskSummary {
  task: string;
  pairs: number;
  withPass: number;
  withoutPass: number;
}

export interface Row1Summary {
  tasks: Row1TaskSummary[];
  pairs: number;
  with: ArmStats;
  without: ArmStats;
}

export interface Row2Arm {
  runs: number;
  skillRuns: number;
  rightFirst: number;
  rightFirstRate: number;
  plainRuns: number;
  needless: number;
  needlessRate: number;
  switchedOff: number;
  switchedOffRefused: number;
  passes: number;
  passRate: number;
  tokens: number;
  costUsd: number | null;
}

export interface Row2Verdict {
  available: boolean;
  rightFirstDelta: number;
  needlessDelta: number;
  hintOn: boolean;
}

export interface Row2Summary {
  arms: { list: Row2Arm; hint: Row2Arm };
  pairs: number;
  verdict: Row2Verdict;
}

export interface ReportSummary {
  row1?: Row1Summary;
  row2?: Row2Summary;
  errors: RunLine[];
}

export function dedupeLines(lines: readonly RunLine[]): RunLine[] {
  const latest = new Map<string, RunLine>();
  for (const line of lines) latest.set(`${line.row}|${line.task}|${line.arm}|${line.rep}|${line.model}`, line);
  return [...latest.values()];
}

function tokensOf(line: RunLine): number {
  return (typeof line.tokensIn === "number" ? line.tokensIn : 0) + (typeof line.tokensOut === "number" ? line.tokensOut : 0);
}

function sumCost(lines: readonly RunLine[]): number | null {
  let total = 0;
  for (const line of lines) {
    if (line.costUsd === null || typeof line.costUsd !== "number" || !Number.isFinite(line.costUsd)) return null;
    total += line.costUsd;
  }
  return total;
}

function armStats(lines: readonly RunLine[]): ArmStats {
  const passes = lines.filter((l) => l.pass).length;
  return {
    runs: lines.length,
    passes,
    passRate: lines.length > 0 ? (passes / lines.length) * 100 : 0,
    tokens: lines.reduce((sum, l) => sum + tokensOf(l), 0),
    costUsd: sumCost(lines),
  };
}

function pairKey(line: RunLine): string {
  return `${line.task}|${line.rep}|${line.model}`;
}

export function summarizeRow1(lines: readonly RunLine[]): Row1Summary {
  const buckets = new Map<string, { with?: RunLine; without?: RunLine }>();
  for (const line of lines) {
    if (line.row !== 1 || isProviderFailure(line.error)) continue;
    if (line.arm !== "with" && line.arm !== "without") continue;
    const key = pairKey(line);
    const bucket = buckets.get(key) ?? {};
    bucket[line.arm] = line;
    buckets.set(key, bucket);
  }
  const byTask = new Map<string, { pairs: number; withPass: number; withoutPass: number }>();
  const withLines: RunLine[] = [];
  const withoutLines: RunLine[] = [];
  let pairs = 0;
  for (const bucket of buckets.values()) {
    if (bucket.with === undefined || bucket.without === undefined) continue;
    pairs += 1;
    withLines.push(bucket.with);
    withoutLines.push(bucket.without);
    const task = bucket.with.task;
    const entry = byTask.get(task) ?? { pairs: 0, withPass: 0, withoutPass: 0 };
    entry.pairs += 1;
    if (bucket.with.pass) entry.withPass += 1;
    if (bucket.without.pass) entry.withoutPass += 1;
    byTask.set(task, entry);
  }
  const tasks = [...byTask.entries()].map(([task, v]) => ({
    task,
    pairs: v.pairs,
    withPass: v.withPass,
    withoutPass: v.withoutPass,
  }));
  return { tasks, pairs, with: armStats(withLines), without: armStats(withoutLines) };
}

function row2Arm(lines: readonly RunLine[]): Row2Arm {
  const skill = lines.filter((l) => l.firstOpenedRight !== null);
  const plain = lines.filter((l) => l.firstOpenedRight === null);
  const rightFirst = skill.filter((l) => l.firstOpenedRight === true).length;
  const needless = plain.filter((l) => l.needless === true).length;
  const passes = lines.filter((l) => l.pass).length;
  return {
    runs: lines.length,
    skillRuns: skill.length,
    rightFirst,
    rightFirstRate: skill.length > 0 ? (rightFirst / skill.length) * 100 : 0,
    plainRuns: plain.length,
    needless,
    needlessRate: plain.length > 0 ? (needless / plain.length) * 100 : 0,
    switchedOff: lines.reduce((sum, l) => sum + (l.readSwitchedOff ?? 0), 0),
    switchedOffRefused: lines.reduce((sum, l) => sum + (l.readSwitchedOffRefused ?? 0), 0),
    passes,
    passRate: lines.length > 0 ? (passes / lines.length) * 100 : 0,
    tokens: lines.reduce((sum, l) => sum + tokensOf(l), 0),
    costUsd: sumCost(lines),
  };
}

export function summarizeRow2(lines: readonly RunLine[]): Row2Summary {
  const buckets = new Map<string, { list?: RunLine; hint?: RunLine }>();
  for (const line of lines) {
    if (line.row !== 2 || isProviderFailure(line.error)) continue;
    if (line.arm !== "list" && line.arm !== "hint") continue;
    const key = pairKey(line);
    const bucket = buckets.get(key) ?? {};
    bucket[line.arm] = line;
    buckets.set(key, bucket);
  }
  const listLines: RunLine[] = [];
  const hintLines: RunLine[] = [];
  let pairs = 0;
  for (const bucket of buckets.values()) {
    if (bucket.list === undefined || bucket.hint === undefined) continue;
    pairs += 1;
    listLines.push(bucket.list);
    hintLines.push(bucket.hint);
  }
  const list = row2Arm(listLines);
  const hint = row2Arm(hintLines);
  const available = pairs > 0;
  const rightFirstDelta = hint.rightFirstRate - list.rightFirstRate;
  const needlessDelta = hint.needlessRate - list.needlessRate;
  return {
    arms: { list, hint },
    pairs,
    verdict: {
      available,
      rightFirstDelta,
      needlessDelta,
      hintOn: available && rightFirstDelta >= 25 && needlessDelta <= 5,
    },
  };
}

export function summarize(lines: readonly RunLine[]): ReportSummary {
  const deduped = dedupeLines(lines);
  const errors = deduped.filter((line) => line.error !== null);
  const summary: ReportSummary = { errors };
  if (deduped.some((line) => line.row === 1)) summary.row1 = summarizeRow1(deduped);
  if (deduped.some((line) => line.row === 2)) summary.row2 = summarizeRow2(deduped);
  return summary;
}

function pct(rate: number): string {
  return `${rate.toFixed(1)}%`;
}

function costText(value: number | null | undefined): string {
  if (value === null || value === undefined) return "unknown";
  return `$${value.toFixed(4)}`;
}

export function formatReport(summary: ReportSummary): string {
  const out: string[] = [];
  let ruleLine: string | null = null;
  if (summary.row1 !== undefined) {
    const r = summary.row1;
    out.push("Row 1: does a skill help at all?");
    out.push("task                 with          without       pairs");
    for (const t of r.tasks) {
      out.push(
        `${t.task.padEnd(20)} ${`${t.withPass}/${t.pairs}`.padEnd(13)} ${`${t.withoutPass}/${t.pairs}`.padEnd(13)} ${t.pairs}`,
      );
    }
    out.push(
      `${"TOTAL".padEnd(20)} ${`${r.with.passes}/${r.with.runs} (${pct(r.with.passRate)})`.padEnd(13)} ` +
        `${`${r.without.passes}/${r.without.runs} (${pct(r.without.passRate)})`.padEnd(13)} ${r.pairs}`,
    );
    out.push(`tokens: with ${r.with.tokens}, without ${r.without.tokens}`);
    out.push(`cost USD: with ${costText(r.with.costUsd)}, without ${costText(r.without.costUsd)}`);
    out.push("");
  }
  if (summary.row2 !== undefined) {
    const r = summary.row2;
    out.push("Row 2: does a one-line hint help on top of the skill list?");
    out.push("arm   right-first (skill tasks)  needless (plain tasks)  switched-off partner  pass rate       tokens   cost USD");
    for (const arm of ["list", "hint"] as const) {
      const a = r.arms[arm];
      const right = `${a.rightFirst}/${a.skillRuns} (${pct(a.rightFirstRate)})`;
      const needless = `${a.needless}/${a.plainRuns} (${pct(a.needlessRate)})`;
      const off = `${a.switchedOff} (${a.switchedOffRefused} refused)`;
      const pass = `${a.passes}/${a.runs} (${pct(a.passRate)})`;
      out.push(
        `${arm.padEnd(5)} ${right.padEnd(27)} ${needless.padEnd(23)} ${off.padEnd(21)} ${pass.padEnd(15)} ${String(a.tokens).padEnd(8)} ${costText(a.costUsd)}`,
      );
    }
    out.push(`paired runs: ${r.pairs}`);
    const v = r.verdict;
    const signed = (n: number): string => `${n >= 0 ? "+" : ""}${n.toFixed(1)}`;
    const result = v.available
      ? `right-first ${signed(v.rightFirstDelta)} points, needless openings ${signed(v.needlessDelta)} points -> hint ${v.hintOn ? "on" : "off"}`
      : "cannot decide without paired runs in both arms";
    ruleLine = `${HINT_RULE}: ${result}`;
  }
  if (summary.errors.length > 0) {
    if (out.length > 0) out.push("");
    out.push("Runs with an error (provider failures are left out of the rates, the rest count as failed):");
    for (const e of summary.errors) {
      out.push(`row ${e.row} | ${e.task} | ${e.arm} | rep ${e.rep} | ${e.error}`);
    }
  }
  if (ruleLine !== null) {
    if (out.length > 0) out.push("");
    out.push(ruleLine);
  }
  return out.join("\n");
}

export function reportFromFiles(paths: readonly string[]): { summary: ReportSummary; text: string } {
  const lines: RunLine[] = [];
  for (const path of paths) {
    const text = readFileSync(path, "utf8");
    lines.push(...parseRunLines(text, path));
  }
  const summary = summarize(lines);
  return { summary, text: formatReport(summary) };
}

if (import.meta.main) {
  const paths = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  if (paths.length === 0) {
    console.error("usage: bun evals/skills/report.ts <file.jsonl> [...]");
    process.exit(2);
  }
  try {
    console.log(reportFromFiles(paths).text);
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(2);
  }
}
