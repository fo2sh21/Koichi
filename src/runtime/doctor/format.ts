import type { Finding, DoctorTotals } from "./checks.ts";
import { sanitizeLine } from "./helpers.ts";
import type { SessionMeta } from "./load.ts";

export interface DoctorReport {
  sessionId: string | null;
  runIds: string[];
  totals: DoctorTotals;
  findings: Finding[];
  sessionMeta: SessionMeta | null;
}

const LEVEL_RANK: Record<Finding["level"], number> = { error: 0, warn: 1, info: 2 };

export function sortFindings(findings: Finding[]): Finding[] {
  return [...findings].sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level] || a.code.localeCompare(b.code));
}

function fmtUsd(n: number): string {
  return `$${n.toFixed(4)}`;
}

function fmtPct(n: number): string {
  return `${(100 * n).toFixed(1)}%`;
}

export function formatText(report: DoctorReport): string {
  const lines: string[] = [];
  const meta = report.sessionMeta;
  const label = report.sessionId ?? report.runIds[0] ?? "unknown";
  const scope = report.sessionId ? "session" : "run";
  const title = meta?.title ? ` ${sanitizeLine(meta.title)}` : "";
  const folder = meta ? ` ${sanitizeLine(meta.projectRoot)}` : "";
  const model = meta?.model ? ` ${sanitizeLine(meta.model)}` : "";
  const turns = meta ? ` ${meta.turns} turns` : ` ${report.runIds.length} runs`;
  lines.push(`doctor ${scope} ${label}${title} | folder:${folder} | model:${model} |${turns}`);
  const t = report.totals;
  const byTool = Object.entries(t.toolCallsByTool)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${sanitizeLine(k)}x${v}`)
    .join(", ");
  lines.push(
    `totals: model calls ${t.modelCalls}, tool calls ${t.toolCalls}${byTool ? ` (${byTool})` : ""}, in ${t.tokensIn} / cached ${t.tokensCached} / new ${t.tokensNew} / out ${t.tokensOut} / reasoning ${t.tokensReasoning}, cost ${fmtUsd(t.costUsd)}, cache ${fmtPct(t.cacheShare)}, wall ${Math.round(t.wallTimeMs / 1000)}s, ${t.modelCallsPerToolCall.toFixed(2)} model calls per tool call`,
  );
  for (const f of sortFindings(report.findings)) {
    const ev = f.eventIds.length > 0 ? ` (events ${f.eventIds.join(",")})` : "";
    lines.push(`- [${f.level}] ${f.code}: ${sanitizeLine(f.message)}${ev}`);
    for (const ex of f.examples ?? []) lines.push(`    e.g. ${sanitizeLine(ex)}`);
  }
  return lines.join("\n");
}

export function formatJson(report: DoctorReport): {
  sessionId: string | null;
  runIds: string[];
  totals: DoctorTotals;
  findings: { level: string; code: string; message: string; eventIds: number[] }[];
} {
  const totals: DoctorTotals = {
    modelCalls: report.totals.modelCalls,
    toolCalls: report.totals.toolCalls,
    toolCallsByTool: Object.fromEntries(Object.entries(report.totals.toolCallsByTool).sort(([a], [b]) => (a < b ? -1 : 1))),
    tokensIn: report.totals.tokensIn,
    tokensCached: report.totals.tokensCached,
    tokensNew: report.totals.tokensNew,
    tokensOut: report.totals.tokensOut,
    tokensReasoning: report.totals.tokensReasoning,
    costUsd: report.totals.costUsd,
    cacheShare: report.totals.cacheShare,
    wallTimeMs: report.totals.wallTimeMs,
    modelCallsPerToolCall: report.totals.modelCallsPerToolCall,
  };
  return {
    sessionId: report.sessionId,
    runIds: [...report.runIds],
    totals,
    findings: sortFindings(report.findings).map((f) => ({ level: f.level, code: f.code, message: f.message, eventIds: [...f.eventIds] })),
  };
}
