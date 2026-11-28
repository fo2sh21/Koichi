import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DoctorJson, ScenarioResult } from "./types.ts";

export interface RunReport {
  results: ScenarioResult[];
  doctorById: Record<string, DoctorJson | null>;
}

export function buildSummary(report: RunReport): string {
  const lines: string[] = [];
  lines.push(`# scenarios v1: ${report.results.filter((r) => r.pass).length}/${report.results.length} pass`);
  lines.push("");
  lines.push("| scenario | result | exit | calls | asks | tokens in/out | cost | doc |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const r of report.results) {
    lines.push(
      `| ${r.id} | ${r.pass ? "pass" : "FAIL"} | ${r.exitCode} | ${r.calls} | ${r.asks} | ${r.tokensIn}/${r.tokensOut} | $${r.costUsd.toFixed(4)} | ${r.docErrors}E ${r.docWarns}W |`,
    );
  }
  const totals = report.results.reduce(
    (a, r) => ({ calls: a.calls + r.calls, asks: a.asks + r.asks, cost: a.cost + r.costUsd }),
    { calls: 0, asks: 0, cost: 0 },
  );
  lines.push("");
  lines.push(`totals: ${totals.calls} tool calls, ${totals.asks} asks, $${totals.cost.toFixed(4)}`);
  for (const r of report.results) {
    if (r.pass) continue;
    lines.push("");
    lines.push(`## ${r.id} (FAIL)`);
    for (const n of r.notes) lines.push(`- ${n}`);
    if (r.keptDir !== null) lines.push(`- kept dir: ${r.keptDir}`);
    const d = report.doctorById[r.id];
    if (d) {
      for (const f of d.findings) lines.push(`- doctor [${f.level}] ${f.code}: ${f.message}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function writeReport(outDir: string, report: RunReport): { jsonPath: string; mdPath: string } {
  mkdirSync(outDir, { recursive: true });
  const jsonPath = join(outDir, "results.json");
  const mdPath = join(outDir, "summary.md");
  writeFileSync(jsonPath, `${JSON.stringify({ results: report.results }, null, 2)}\n`);
  writeFileSync(mdPath, buildSummary(report));
  return { jsonPath, mdPath };
}
