import { existsSync, readFileSync } from "node:fs";
import type { RunResult } from "./run-task.ts";

export type Verdict = "helped" | "same" | "hurt";

export interface ScoredRun {
  success: boolean;
  tokensIn: number;
}

export function median(nums: number[]): number {
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function classify(baseRuns: ScoredRun[], armRuns: ScoredRun[]): Verdict {
  if (baseRuns.length === 0 || armRuns.length === 0) return "same";
  const baseOk = median(baseRuns.map((r) => (r.success ? 1 : 0)));
  const armOk = median(armRuns.map((r) => (r.success ? 1 : 0)));
  if (armOk > baseOk) return "helped";
  if (armOk < baseOk) return "hurt";
  const baseTokens = median(baseRuns.map((r) => r.tokensIn));
  const armTokens = median(armRuns.map((r) => r.tokensIn));
  if (armTokens < baseTokens * 0.85) return "helped";
  if (armTokens > baseTokens * 1.15) return "hurt";
  return "same";
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

export function compareResults(results: RunResult[], base: string, vs: string): { verdicts: Map<string, Verdict>; hurt: string[] } {
  const byTask = new Map<string, { base: ScoredRun[]; arm: ScoredRun[] }>();
  for (const r of results) {
    if (r.arm !== base && r.arm !== vs) continue;
    const slot = byTask.get(r.taskId) ?? { base: [], arm: [] };
    (r.arm === base ? slot.base : slot.arm).push(r);
    byTask.set(r.taskId, slot);
  }
  const verdicts = new Map<string, Verdict>();
  const hurt: string[] = [];
  for (const [taskId, slot] of [...byTask].sort()) {
    const v = classify(slot.base, slot.arm);
    verdicts.set(taskId, v);
    if (v === "hurt") hurt.push(taskId);
  }
  return { verdicts, hurt };
}

if (import.meta.main) {
  const file = arg("--results");
  const base = arg("--base");
  const vs = arg("--vs");
  if (file === undefined || base === undefined || vs === undefined) {
    console.error("usage: compare.ts --results <out>/results.jsonl --base baseline --vs <arm>");
    process.exit(2);
  }
  if (!existsSync(file)) {
    console.error(`results file not found: ${file}`);
    process.exit(2);
  }
  const results: RunResult[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (t.length === 0) continue;
    results.push(JSON.parse(t) as RunResult);
  }
  const { verdicts, hurt } = compareResults(results, base, vs);
  const counts = { helped: 0, same: 0, hurt: 0 };
  for (const v of verdicts.values()) counts[v] += 1;
  console.log(`base=${base} vs=${vs}: helped=${counts.helped} same=${counts.same} hurt=${counts.hurt}`);
  for (const taskId of hurt) console.log(`hurt: ${taskId}`);
}
