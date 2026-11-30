import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RunResult } from "./run-task.ts";

export function median(nums: number[]): number | null {
  if (nums.length === 0) return null;
  const s = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

function fmt(n: number | null): string {
  if (n === null) return "-";
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function armSection(results: RunResult[]): string[] {
  const lines: string[] = [];
  const byArm = new Map<string, RunResult[]>();
  for (const r of results) {
    const list = byArm.get(r.arm) ?? [];
    list.push(r);
    byArm.set(r.arm, list);
  }
  for (const [arm, rs] of [...byArm].sort()) {
    const solved = rs.filter((r) => r.success);
    const asks = rs.filter((r) => r.endedOnAsk);
    const firstTurns = solved.map((r) => r.firstGoldTurn).filter((v): v is number => v !== null);
    lines.push(`## arm ${arm} (${rs.length} runs)`);
    lines.push(`- success rate: ${solved.length}/${rs.length}`);
    lines.push(`- ended on ask: ${asks.length}`);
    lines.push(`- solved medians: tokensIn ${fmt(median(solved.map((r) => r.tokensIn)))} / toolCalls ${fmt(median(solved.map((r) => r.toolCalls)))} / wallTimeMs ${fmt(median(solved.map((r) => r.wallTimeMs)))} / firstGoldTurn ${fmt(median(firstTurns))}`);
    lines.push(`- total cost: $${rs.reduce((a, r) => a + r.costUsd, 0).toFixed(4)}`);
    for (const ref of [true, false]) {
      const sub = rs.filter((r) => r.refQuestion === ref);
      if (sub.length === 0) continue;
      lines.push(`- refQuestion=${ref}: ${sub.filter((r) => r.success).length}/${sub.length} solved`);
    }
    const byRepo = new Map<string, RunResult[]>();
    for (const r of rs) {
      const list = byRepo.get(r.repo) ?? [];
      list.push(r);
      byRepo.set(r.repo, list);
    }
    for (const [repo, sub] of [...byRepo].sort()) {
      lines.push(`- repo ${repo}: ${sub.filter((r) => r.success).length}/${sub.length} solved`);
    }
  }
  return lines;
}

function taskTable(results: RunResult[]): string[] {
  const lines = ["## per-task", "", "| task | arm | successes/runs | median tokensIn | median toolCalls |", "| --- | --- | --- | --- | --- |"];
  const groups = new Map<string, RunResult[]>();
  for (const r of results) {
    const key = `${r.taskId} ${r.arm}`;
    const list = groups.get(key) ?? [];
    list.push(r);
    groups.set(key, list);
  }
  for (const [key, rs] of [...groups].sort()) {
    const [taskId, arm] = key.split(" ");
    lines.push(`| ${taskId} | ${arm} | ${rs.filter((r) => r.success).length}/${rs.length} | ${fmt(median(rs.map((r) => r.tokensIn)))} | ${fmt(median(rs.map((r) => r.toolCalls)))} |`);
  }
  return lines;
}

export function buildReport(results: RunResult[]): string {
  const solved = results.filter((r) => r.success).length;
  return [`# graph eval: ${solved}/${results.length} solved`, "", ...armSection(results), "", ...taskTable(results), ""].join("\n");
}

export function writeReport(outDir: string, results: RunResult[]): string {
  mkdirSync(outDir, { recursive: true });
  const mdPath = join(outDir, "report.md");
  writeFileSync(mdPath, buildReport(results));
  return mdPath;
}
