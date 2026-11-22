import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CorpusSummary, SuiteSummary, TaskResult } from "./metrics.ts";

export interface EvalReport {
  label: string;
  provider: string;
  corpus: CorpusSummary;
  golden: SuiteSummary;
  overall: SuiteSummary;
  corpusTasks: TaskResult[];
  goldenTasks: TaskResult[];
  takenAt?: string;
}

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(4);
}

function money(n: number | null): string {
  return n === null ? "null" : `$${n.toFixed(6)}`;
}

function summaryRows(s: SuiteSummary): string[][] {
  return [
    ["total", String(s.total)],
    ["successes", String(s.successes)],
    ["success rate", s.successRate.toFixed(4)],
    ["total cost", money(s.totalCostUsd)],
    ["cost per success", money(s.costPerSuccess)],
    ["cache hit rate", s.cacheHitRatio === null ? "null" : s.cacheHitRatio.toFixed(4)],
    ["mean tool calls", fmt(s.meanToolCalls)],
    ["share over 20 tool calls", s.shareOver20.toFixed(4)],
    ["skipped (budget)", String(s.skipped)],
  ];
}

function table(head: string[], rows: string[][]): string {
  const lines = [`| ${head.join(" | ")} |`, `| ${head.map(() => "---").join(" | ")} |`];
  for (const r of rows) lines.push(`| ${r.join(" | ")} |`);
  return lines.join("\n");
}

export function renderMarkdown(r: EvalReport): string {
  const parts = [
    `# Eval v0 report: ${r.label}`,
    "",
    `provider: ${r.provider}`,
    "",
    "## Corpus",
    "",
    table(["metric", "value"], [
      ...summaryRows(r.corpus),
      ["answerable", `${r.corpus.answerableSuccesses}/${r.corpus.answerableTotal}`],
      ["no-answer", `${r.corpus.noAnswerSuccesses}/${r.corpus.noAnswerTotal}`],
      ["false abstain", String(r.corpus.falseAbstain)],
      ["false answer", String(r.corpus.falseAnswer)],
    ]),
    "",
    "## Golden",
    "",
    table(["metric", "value"], summaryRows(r.golden)),
    "",
    "## Overall",
    "",
    table(["metric", "value"], summaryRows(r.overall)),
    "",
    "## Golden tasks",
    "",
    table(
      ["task", "success", "status", "tool calls", "cost"],
      r.goldenTasks.map((t) => [t.name, String(t.success), t.status, String(t.toolCalls), money(t.costUsd)]),
    ),
    "",
  ];
  return parts.join("\n");
}

export function writeReport(outDir: string, label: string, report: EvalReport): { jsonPath: string; mdPath: string } {
  mkdirSync(outDir, { recursive: true });
  const jsonPath = join(outDir, `${label}.json`);
  const mdPath = join(outDir, `${label}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(mdPath, renderMarkdown(report));
  return { jsonPath, mdPath };
}
