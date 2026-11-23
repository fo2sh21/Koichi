import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ArmSummary, BenchTaskResult } from "./run.ts";

export interface BenchReport {
  label: string;
  provider: string;
  editPolicy: string;
  arms: ArmSummary[];
  tasks: BenchTaskResult[];
  takenAt?: string;
}

function money(n: number | null): string {
  return n === null ? "null" : `$${n.toFixed(6)}`;
}

function table(head: string[], rows: string[][]): string {
  const lines = [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`];
  for (const r of rows) lines.push(`| ${r.join(" | ")} |`);
  return lines.join("\n");
}

function armRows(a: ArmSummary): string[][] {
  const reasons = Object.entries(a.failReasons)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  return [
    ["tasks", String(a.total)],
    ["successes", String(a.successes)],
    ["success rate", a.successRate.toFixed(4)],
    ["mean tool calls", a.meanToolCalls.toFixed(2)],
    ["mean edit attempts", a.meanEditAttempts.toFixed(2)],
    ["failed edits by reason", reasons === "" ? "none" : reasons],
    ["tokens in", String(a.tokensIn)],
    ["tokens out", String(a.tokensOut)],
    ["total cost", money(a.totalCostUsd)],
    ["cost per success", money(a.costPerSuccess)],
    ["skipped (budget)", String(a.skipped)],
  ];
}

export function renderBenchMarkdown(r: BenchReport): string {
  const parts = [
    `# Hashline bench: ${r.label}`,
    "",
    `provider: ${r.provider}`,
    "",
    `edit policy: ${r.editPolicy}`,
    "",
  ];
  for (const a of r.arms) {
    parts.push(`## Arm: ${a.arm}`, "", table(["metric", "value"], armRows(a)), "");
  }
  parts.push(
    "## Tasks",
    "",
    table(
      ["task", "arm", "success", "status", "tool calls", "edits", "fail reason"],
      r.tasks.map((t) => [
        t.task,
        t.arm,
        String(t.success),
        t.status,
        String(t.toolCalls),
        String(t.editAttempts),
        t.failReason ?? "",
      ]),
    ),
    "",
  );
  return parts.join("\n");
}

export function writeBenchReport(outDir: string, label: string, report: BenchReport): { jsonPath: string; mdPath: string } {
  mkdirSync(outDir, { recursive: true });
  const jsonPath = join(outDir, `${label}.json`);
  const mdPath = join(outDir, `${label}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(mdPath, renderBenchMarkdown(report));
  return { jsonPath, mdPath };
}
