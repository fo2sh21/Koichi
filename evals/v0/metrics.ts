import type { LogEvent } from "../../src/core/event-log.ts";
import { auditCache } from "../../src/runtime/audit-cache.ts";

export interface TaskResult {
  id: string;
  suite: "corpus" | "golden";
  name: string;
  success: boolean;
  costUsd: number;
  promptTokens: number;
  cacheReadTokens: number;
  toolCalls: number;
  status: string;
  reason?: string;
  answerable?: boolean;
  falseAbstain?: boolean;
  falseAnswer?: boolean;
  final?: string;
}

export interface SuiteSummary {
  total: number;
  successes: number;
  successRate: number;
  totalCostUsd: number;
  costPerSuccess: number | null;
  cacheHitRatio: number | null;
  meanToolCalls: number;
  shareOver20: number;
  skipped: number;
}

export interface CorpusSummary extends SuiteSummary {
  answerableTotal: number;
  answerableSuccesses: number;
  noAnswerTotal: number;
  noAnswerSuccesses: number;
  falseAbstain: number;
  falseAnswer: number;
}

function usageOf(e: LogEvent): { cost: number; prompt: number; cached: number } | null {
  if (e.kind !== "model.response") return null;
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(e.payload) as Record<string, unknown>;
  } catch {
    return null;
  }
  const u = payload.usage as Record<string, unknown> | undefined;
  if (typeof u !== "object" || u === null) return null;
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const price = num(u.priceUsd) ?? num(u.providerCostUsd) ?? 0;
  return { cost: price, prompt: num(payload.promptTokens) ?? num(u.inputTokens) ?? 0, cached: num(u.cacheReadTokens) ?? 0 };
}

export function metricsFromEvents(events: readonly LogEvent[]): {
  costUsd: number;
  promptTokens: number;
  cacheReadTokens: number;
  toolCalls: number;
} {
  let costUsd = 0;
  let promptTokens = 0;
  let cacheReadTokens = 0;
  let toolCalls = 0;
  for (const e of events) {
    const u = usageOf(e);
    if (u) {
      costUsd += u.cost;
      promptTokens += u.prompt;
      cacheReadTokens += u.cached;
    }
    if (e.kind === "tool.result") toolCalls++;
  }
  return { costUsd, promptTokens, cacheReadTokens, toolCalls };
}

export function summarize(all: TaskResult[], allEvents: readonly LogEvent[]): SuiteSummary {
  const results = all.filter((r) => r.status !== "skipped");
  const total = results.length;
  const successes = results.filter((r) => r.success).length;
  const totalCostUsd = results.reduce((a, r) => a + r.costUsd, 0);
  const over20 = results.filter((r) => r.toolCalls > 20).length;
  return {
    total,
    successes,
    successRate: total > 0 ? successes / total : 0,
    totalCostUsd,
    costPerSuccess: successes > 0 ? totalCostUsd / successes : null,
    cacheHitRatio: auditCache(allEvents).cache.hitRatio,
    meanToolCalls: total > 0 ? results.reduce((a, r) => a + r.toolCalls, 0) / total : 0,
    shareOver20: total > 0 ? over20 / total : 0,
    skipped: all.length - total,
  };
}

export function summarizeCorpus(all: TaskResult[]): Omit<CorpusSummary, keyof SuiteSummary> {
  const results = all.filter((r) => r.status !== "skipped");
  const ans = results.filter((r) => r.answerable === true);
  const none = results.filter((r) => r.answerable === false);
  return {
    answerableTotal: ans.length,
    answerableSuccesses: ans.filter((r) => r.success).length,
    noAnswerTotal: none.length,
    noAnswerSuccesses: none.filter((r) => r.success).length,
    falseAbstain: ans.filter((r) => r.falseAbstain === true).length,
    falseAnswer: none.filter((r) => r.falseAnswer === true).length,
  };
}
