import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DoctorJson } from "../scenarios/types.ts";

export interface PolyResult {
  lang: string;
  name: string;
  pass1: boolean;
  pass2: boolean;
  testChanged: boolean;
  execExits: number[];
  execStderr?: string[];
  toolCalls: number;
  modelCalls: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  wallMs: number;
  docErrors: number;
  docWarns: number;
  keptDir: string | null;
  infraError?: boolean;
}

export interface PolyReport {
  results: PolyResult[];
  doctorById: Record<string, DoctorJson | null>;
}

export function polyKey(lang: string, name: string): string {
  return `${lang}/${name}`;
}

function money(n: number): string {
  return `$${n.toFixed(4)}`;
}

function rate(pass: number, total: number): string {
  if (total === 0) return "n/a";
  return `${((100 * pass) / total).toFixed(1)}%`;
}

function perSuccess(total: number, successes: number, fmt: (n: number) => string): string {
  if (successes === 0) return "n/a";
  return fmt(total / successes);
}

export interface ScopeTotals {
  count: number;
  pass1: number;
  pass2: number;
  cost: number;
  calls: number;
}

export function scopeTotals(results: PolyResult[]): ScopeTotals {
  const t: ScopeTotals = { count: 0, pass1: 0, pass2: 0, cost: 0, calls: 0 };
  for (const r of results) {
    t.count += 1;
    if (r.pass1) t.pass1 += 1;
    if (r.pass2) t.pass2 += 1;
    t.cost += r.costUsd;
    t.calls += r.toolCalls;
  }
  return t;
}

function totalsLine(label: string, t: ScopeTotals): string {
  return `${label}: ${t.count} exercises, pass@1 ${t.pass1}/${t.count} (${rate(t.pass1, t.count)}), pass@2 ${t.pass2}/${t.count} (${rate(t.pass2, t.count)}), cost ${money(t.cost)}, cost/success ${perSuccess(t.cost, t.pass2, money)}, calls/success ${perSuccess(t.calls, t.pass2, (n) => n.toFixed(1))}`;
}

export function buildSummary(report: PolyReport): string {
  const lines: string[] = [];
  const t = scopeTotals(report.results);
  lines.push(`# polyglot: ${t.pass1}/${t.count} pass@1, ${t.pass2}/${t.count} pass@2`);
  lines.push("");
  lines.push("| lang | exercise | pass@1 | pass@2 | test changed | exec exits | tool calls | model calls | tokens in/out | cost | wall s | doc |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const r of report.results) {
    lines.push(
      `| ${r.lang} | ${r.name} | ${r.pass1 ? "pass" : "FAIL"} | ${r.pass2 ? "pass" : r.infraError ? "INFRA" : "FAIL"} | ${r.testChanged ? "yes" : "no"} | ${r.execExits.join(",")} | ${r.toolCalls} | ${r.modelCalls} | ${r.tokensIn}/${r.tokensOut} | ${money(r.costUsd)} | ${(r.wallMs / 1000).toFixed(1)} | ${r.docErrors}E ${r.docWarns}W |`,
    );
  }
  lines.push("");
  for (const lang of [...new Set(report.results.map((r) => r.lang))].sort()) {
    lines.push(totalsLine(`totals ${lang}`, scopeTotals(report.results.filter((r) => r.lang === lang))));
  }
  lines.push(totalsLine("totals overall", t));
  const codeCounts = new Map<string, number>();
  for (const key of Object.keys(report.doctorById)) {
    for (const f of report.doctorById[key]?.findings ?? []) {
      codeCounts.set(f.code, (codeCounts.get(f.code) ?? 0) + 1);
    }
  }
  lines.push(
    `doctor codes: ${codeCounts.size === 0 ? "none" : [...codeCounts.entries()].sort().map(([c, n]) => `${c} x${n}`).join(", ")}`,
  );
  for (const r of report.results) {
    if (r.pass2) continue;
    const infra = r.infraError === true;
    lines.push("");
    lines.push(`## ${r.lang}/${r.name} (${infra ? "INFRA" : "FAIL"})`);
    lines.push(`- pass@1: ${r.pass1}, test changed: ${r.testChanged}, exec exits: ${r.execExits.join(",")}`);
    if (r.keptDir !== null) lines.push(`- kept dir: ${r.keptDir}`);
    r.execExits.forEach((code, i) => {
      const err = r.execStderr?.[i];
      if (code === 3 && err !== undefined && err.length > 0) {
        lines.push(`- exec stderr (try ${i + 1}, exit 3):`);
        lines.push("```");
        lines.push(err);
        lines.push("```");
      }
    });
    for (const f of report.doctorById[polyKey(r.lang, r.name)]?.findings ?? []) {
      lines.push(`- doctor [${f.level}] ${f.code}: ${f.message}`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export function writeReport(outDir: string, report: PolyReport): { jsonPath: string; mdPath: string } {
  mkdirSync(outDir, { recursive: true });
  const jsonPath = join(outDir, "results.json");
  const mdPath = join(outDir, "summary.md");
  writeFileSync(jsonPath, `${JSON.stringify({ results: report.results }, null, 2)}\n`);
  writeFileSync(mdPath, buildSummary(report));
  return { jsonPath, mdPath };
}
