import type { RunLine, TaskSpec } from "./runtime.ts";

export interface PlannedRun {
  row: 1 | 2;
  task: TaskSpec;
  arm: string;
  rep: number;
}

export const ARMS: Record<1 | 2, string[]> = { 1: ["with", "without"], 2: ["list", "hint"] };

export function planRuns(row: 1 | 2, tasks: readonly TaskSpec[], reps: number, only?: readonly string[]): PlannedRun[] {
  const wanted = tasks.filter((task) => (row === 1 ? task.row1 : true)).filter((task) => only === undefined || only.includes(task.id));
  const plan: PlannedRun[] = [];
  for (let rep = 1; rep <= reps; rep++) {
    for (const task of wanted) {
      for (const arm of ARMS[row]) plan.push({ row, task, arm, rep });
    }
  }
  return plan;
}

export function comboKey(item: { row: number; task: string | { id: string }; arm: string; rep: number }, model: string): string {
  const task = typeof item.task === "string" ? item.task : item.task.id;
  return `${item.row}|${task}|${item.arm}|${item.rep}|${model}`;
}

export function isProviderFailure(error: string | null): boolean {
  if (error === null || /^timed out after \d+ ms$/.test(error)) return false;
  return /provider_error|\b429\b|\b5\d\d\b|ECONN|ENOTFOUND|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|fetch failed|no connection|unable to connect|connection (?:refused|reset|closed)|socket hang up|network|dns|getaddrinfo|offline|timed out/i.test(error);
}

export function providerFailureStreak(previous: number, line: Pick<RunLine, "error">, limit = 3): { streak: number; stop: boolean } {
  if (line.error !== null && isProviderFailure(line.error)) {
    const streak = previous + 1;
    return { streak, stop: streak >= limit };
  }
  return { streak: 0, stop: false };
}

export function pendingFrom(plan: readonly PlannedRun[], existing: readonly RunLine[], model: string): PlannedRun[] {
  const latest = new Map<string, RunLine>();
  for (const line of existing) latest.set(comboKey(line, line.model), line);
  return plan.filter((p) => {
    const previous = latest.get(comboKey(p, model));
    if (previous === undefined) return true;
    return previous.error !== null && isProviderFailure(previous.error);
  });
}

export function sumCosts(lines: readonly RunLine[]): { spent: number; maxCost: number; hasUnknown: boolean } {
  let spent = 0;
  let maxCost = 0;
  let hasUnknown = false;
  for (const line of lines) {
    if (typeof line.costUsd !== "number" || !Number.isFinite(line.costUsd)) {
      hasUnknown = true;
      continue;
    }
    spent += line.costUsd;
    if (line.costUsd > maxCost) maxCost = line.costUsd;
  }
  return { spent, maxCost, hasUnknown };
}

export function budgetWouldPass(spent: number, maxCost: number, inFlight: number, maxUsd: number): boolean {
  return spent + (inFlight + 1) * maxCost > maxUsd + 1e-9;
}
