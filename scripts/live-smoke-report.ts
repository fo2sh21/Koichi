import { defaultRegistry } from "../src/tools/registry.ts";
import { existsSync, readFileSync } from "node:fs";
import { budgetStatus, openLog, readRun, type LogEvent } from "../src/core/event-log.ts";
import { projectedTranscript } from "../src/core/projections.ts";
import { writeTmpThenRename } from "../src/core/state-dir.ts";
import { loadTranscriptItem } from "../src/core/transcript.ts";
import type { GraphRunOutcome } from "../src/graph/executor.ts";
import type { CacheAuditReport } from "../src/runtime/audit-cache.ts";
import { auditRun } from "../src/runtime/cli.ts";

export interface SpendEntry {
  at: string;
  provider: string;
  model: string;
  task: string;
  costUsd: number | null;
}

export interface LiveSpendFile {
  totalUsd: number;
  runs: SpendEntry[];
}

export interface ProviderErrorRecord {
  kind: string;
  status?: number;
  message: string;
}

export interface LiveSmokeTaskReport {
  task: string;
  runId: string;
  pass: boolean;
  status: string;
  pauseReason?: string;
  pauseReasons?: string[];
  turns: number;
  costUsd: number | null;
  costUnknown: boolean;
  priceSources: string[];
  finishReasons: string[];
  hasCacheReadTokens: boolean;
  hasReasoningTokens: boolean;
  hasReasoningItem: boolean;
  hasReasoning: boolean;
  cache: CacheAuditReport;
  compactions: { ok: number; failed: number };
  degraded: { seq: number; provider?: string; cause?: string }[];
  fallbacks: { seq: number; from?: string; to?: string; model?: string; kind?: string; status?: number }[];
  providerErrors: ProviderErrorRecord[];
}

export interface LiveSmokeReport {
  at: string;
  provider: string;
  model: string | null;
  reachability: { ok: boolean; costUsd: number | null };
  tasks: LiveSmokeTaskReport[];
  totals: {
    spentThisRunUsd: number;
    totalUsdAfter: number;
    capUsd: number;
  };
}

export function readSpendFile(path: string): LiveSpendFile {
  if (!existsSync(path)) return { totalUsd: 0, runs: [] };
  const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<LiveSpendFile> | null;
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    typeof parsed.totalUsd !== "number" ||
    !Number.isFinite(parsed.totalUsd) ||
    parsed.totalUsd < 0
  ) {
    throw new Error(`invalid spend file ${path}: totalUsd must be a finite non-negative number`);
  }
  return {
    totalUsd: parsed.totalUsd,
    runs: Array.isArray(parsed.runs) ? parsed.runs : [],
  };
}

export function writeJsonAtomic(path: string, data: unknown): void {
  writeTmpThenRename(`${path}.tmp-${process.pid}`, path, Buffer.from(JSON.stringify(data, null, 2) + "\n", "utf8"), 0o600);
}

export function parsePayload(e: LogEvent): Record<string, unknown> {
  try {
    const p = JSON.parse(e.payload);
    return typeof p === "object" && p !== null ? (p as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function hasToolSuccess(events: readonly LogEvent[], toolName: string): boolean {
  return events.some((e) => {
    if (e.kind !== "tool.result") return false;
    const p = parsePayload(e);
    return p.tool === toolName && p.ok === true;
  });
}

export function summarizeTask(
  task: string,
  runId: string,
  out: GraphRunOutcome,
  db: ReturnType<typeof openLog>,
  stateDir: string,
  providerErrors: ProviderErrorRecord[],
  passCheck: (finalText: string, events: readonly LogEvent[], audit: ReturnType<typeof auditRun>) => boolean,
): LiveSmokeTaskReport {
  const events = readRun(db, runId);
  const audit = auditRun(db, runId, stateDir, defaultRegistry());
  const budget = budgetStatus(db, runId);
  const priceSources = new Set<string>();
  const finishReasons = new Set<string>();
  const degraded: LiveSmokeTaskReport["degraded"] = [];
  const fallbacks: LiveSmokeTaskReport["fallbacks"] = [];
  const pauseReasons: string[] = [];
  let turns = 0;
  let hasCacheReadTokens = false;
  let hasReasoningTokens = false;
  let costUnknown = false;

  for (const e of events) {
    const p = parsePayload(e);
    if (e.kind === "model.response") {
      turns++;
      if (typeof p.finishReason === "string") finishReasons.add(p.finishReason);
      const u = typeof p.usage === "object" && p.usage !== null ? (p.usage as Record<string, unknown>) : undefined;
      if (u) {
        if (typeof u.priceSource === "string") priceSources.add(u.priceSource);
        if (u.priceUsd === null) costUnknown = true;
        if (typeof u.cacheReadTokens === "number") hasCacheReadTokens = true;
        if (typeof u.reasoningTokens === "number") hasReasoningTokens = true;
      }
    } else if (e.kind === "model.turn") {
      if (p.usageEstimated === true || p.estimatedCostUsd === null) costUnknown = true;
    } else if (e.kind === "provider.degraded") {
      degraded.push({
        seq: e.seq,
        ...(typeof p.provider === "string" ? { provider: p.provider } : {}),
        ...(typeof p.cause === "string" ? { cause: p.cause } : {}),
      });
    } else if (e.kind === "provider.fallback") {
      fallbacks.push({
        seq: e.seq,
        ...(typeof p.from === "string" ? { from: p.from } : {}),
        ...(typeof p.to === "string" ? { to: p.to } : {}),
        ...(typeof p.model === "string" ? { model: p.model } : {}),
        ...(typeof p.kind === "string" ? { kind: p.kind } : {}),
        ...(typeof p.status === "number" ? { status: p.status } : {}),
      });
    } else if (e.kind === "run.paused" && Array.isArray(p.reasons)) {
      for (const r of p.reasons) {
        if (typeof r === "string") pauseReasons.push(r);
      }
    }
  }
  if (pauseReasons.includes("cost_unknown")) costUnknown = true;

  let hasReasoningItem = false;
  for (const row of projectedTranscript(db, runId)) {
    const item = loadTranscriptItem(db, row.blob_ref);
    if (item.kind === "assistant" && item.reasoning.length > 0) {
      hasReasoningItem = true;
      break;
    }
  }

  const finalText = typeof out.state.finalAnswer === "string" ? out.state.finalAnswer : "";
  const costUsd = costUnknown && budget.costUsed === 0 ? null : budget.costUsed;

  return {
    task,
    runId,
    pass: out.status === "succeeded" && passCheck(finalText, events, audit),
    status: out.status,
    ...(out.pauseReason ? { pauseReason: out.pauseReason } : {}),
    ...(pauseReasons.length > 0 ? { pauseReasons } : {}),
    turns,
    costUsd,
    costUnknown,
    priceSources: [...priceSources],
    finishReasons: [...finishReasons],
    hasCacheReadTokens,
    hasReasoningTokens,
    hasReasoningItem,
    hasReasoning: hasReasoningTokens || hasReasoningItem,
    cache: audit.cache,
    compactions: audit.compactions,
    degraded,
    fallbacks,
    providerErrors,
  };
}
