import { allEvents, safeParse, stableStringify, unverifiedValue } from "./helpers.ts";
import type { DoctorCheckInput, DoctorTotals, Finding } from "./checks.ts";

function checkAsks(input: DoctorCheckInput): Finding[] {
  const decisions = new Map<string, number>();
  const answerTs: number[] = [];
  let count = 0;
  const pauseTs: number[] = [];
  for (const { e } of allEvents(input)) {
    if (e.kind === "run.paused") {
      const t = Date.parse(e.ts);
      if (Number.isFinite(t)) pauseTs.push(t);
    } else if (e.kind === "approval.answered") {
      const p = safeParse(e.payload);
      count++;
      decisions.set(String(p.decision ?? "unknown"), (decisions.get(String(p.decision ?? "unknown")) ?? 0) + 1);
      const t = Date.parse(e.ts);
      if (Number.isFinite(t)) answerTs.push(t);
    } else if (e.kind === "ask.resolved") {
      const p = safeParse(e.payload);
      count++;
      const d = p.denied === true ? "deny" : typeof p.humanApprovalId === "string" ? "run" : "once";
      decisions.set(d, (decisions.get(d) ?? 0) + 1);
      const t = Date.parse(e.ts);
      if (Number.isFinite(t)) answerTs.push(t);
    }
  }
  answerTs.sort((a, b) => a - b);
  let waitedMs = 0;
  for (const pt of pauseTs.sort((a, b) => a - b)) {
    const ans = answerTs.find((t) => t >= pt);
    if (ans !== undefined) waitedMs += ans - pt;
  }
  const parts = [...decisions.entries()].map(([d, n]) => `${d}x${n}`).join(", ");
  const waited = waitedMs > 0 ? `, waited ~${Math.round(waitedMs / 1000)}s` : "";
  return [
    {
      level: "info" as const,
      code: "asks",
      message: count === 0 ? "0 asks" : `${count} asks (${parts})${waited}`,
      eventIds: [],
    },
  ];
}

function checkNoUnverifiedLine(input: DoctorCheckInput): Finding[] {
  const out: Finding[] = [];
  for (const runId of input.runIds) {
    for (const e of input.eventsByRun.get(runId) ?? []) {
      if (e.kind !== "run.completed") continue;
      const summary = safeParse(e.payload).summary;
      if (typeof summary !== "string") continue;
      const v = unverifiedValue(summary);
      if (v === null) {
        out.push({ level: "warn", code: "no-unverified-line", message: `run ${runId} final answer has no Unverified: line`, eventIds: [e.id] });
      }
    }
  }
  return out;
}

function checkNotCompleted(input: DoctorCheckInput): Finding[] {
  const out: Finding[] = [];
  for (const runId of input.runIds) {
    if (runId === input.sessionId) continue;
    const status = input.runStatuses.get(runId);
    if (status === "failed" || status === "interrupted" || status === "cancelled" || status === "timed_out") {
      const ev = (input.eventsByRun.get(runId) ?? []).at(-1);
      out.push({ level: "error", code: "not-completed", message: `run ${runId} ended ${status}`, eventIds: ev ? [ev.id] : [] });
    } else if (status === "paused") {
      const paused = (input.eventsByRun.get(runId) ?? []).filter((e) => e.kind === "run.paused").at(-1);
      out.push({ level: "error", code: "not-completed", message: `run ${runId} still paused with nobody answering`, eventIds: paused ? [paused.id] : [] });
    }
  }
  return out;
}

function checkUnverifiedCard(input: DoctorCheckInput): Finding[] {
  const out: Finding[] = [];
  for (const runId of input.runIds) {
    for (const e of input.eventsByRun.get(runId) ?? []) {
      if (e.kind !== "run.paused") continue;
      const p = safeParse(e.payload);
      const text = stableStringify(p).toLowerCase();
      if (text.includes("unverified active effects") || p.unverifiedEventIds !== undefined) {
        out.push({ level: "warn", code: "unverified-card", message: `run ${runId} paused on unverified active effects`, eventIds: [e.id] });
      }
    }
  }
  return out;
}

function checkCompaction(input: DoctorCheckInput): Finding[] {
  let ok = 0;
  const failed: number[] = [];
  const tight: number[] = [];
  for (const { e } of allEvents(input)) {
    if (e.kind === "governor.compacted") ok++;
    else if (e.kind === "governor.compaction_failed") failed.push(e.id);
    else if (e.kind === "governor.window_tight") tight.push(e.id);
  }
  const out: Finding[] = [];
  if (ok > 0) out.push({ level: "info", code: "compaction", message: `${ok} compactions`, eventIds: [] });
  if (failed.length > 0) {
    out.push({ level: "warn", code: "compaction", message: `${failed.length} failed compactions`, eventIds: failed });
  }
  if (tight.length > 0) {
    out.push({ level: "warn", code: "compaction", message: "context window too small: compaction left context near the compact threshold", eventIds: tight });
  }
  return out;
}

export function computeTotals(input: DoctorCheckInput): DoctorTotals {
  let modelCalls = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let tokensCached = 0;
  let tokensReasoning = 0;
  let costUsd = 0;
  let minTs = Number.POSITIVE_INFINITY;
  let maxTs = Number.NEGATIVE_INFINITY;
  const toolCallsByTool: Record<string, number> = {};
  for (const { e } of allEvents(input)) {
    const t = Date.parse(e.ts);
    if (Number.isFinite(t)) {
      if (t < minTs) minTs = t;
      if (t > maxTs) maxTs = t;
    }
    if (typeof e.tokens_in === "number" && Number.isFinite(e.tokens_in)) tokensIn += e.tokens_in;
    if (typeof e.tokens_out === "number" && Number.isFinite(e.tokens_out)) tokensOut += e.tokens_out;
    if (typeof e.cost_usd === "number" && Number.isFinite(e.cost_usd)) costUsd += e.cost_usd;
    if (e.kind === "model.response") {
      modelCalls++;
      const u = safeParse(e.payload).usage;
      if (u !== null && typeof u === "object") {
        const uu = u as Record<string, unknown>;
        if (typeof uu.cacheReadTokens === "number" && Number.isFinite(uu.cacheReadTokens)) tokensCached += uu.cacheReadTokens;
        if (typeof uu.reasoningTokens === "number" && Number.isFinite(uu.reasoningTokens)) tokensReasoning += uu.reasoningTokens;
      }
    } else if (e.kind === "tool.proposed") {
      const tool = safeParse(e.payload).tool;
      if (typeof tool === "string") toolCallsByTool[tool] = (toolCallsByTool[tool] ?? 0) + 1;
    }
  }
  const toolCalls = Object.values(toolCallsByTool).reduce((a, b) => a + b, 0);
  return {
    modelCalls,
    toolCalls,
    toolCallsByTool,
    tokensIn,
    tokensCached,
    tokensNew: tokensIn - tokensCached,
    tokensOut,
    tokensReasoning,
    costUsd,
    cacheShare: tokensIn > 0 ? tokensCached / tokensIn : 0,
    wallTimeMs: minTs <= maxTs ? maxTs - minTs : 0,
    modelCallsPerToolCall: toolCalls > 0 ? modelCalls / toolCalls : 0,
  };
}

export function checkRunFindings(input: DoctorCheckInput, totals: DoctorTotals): Finding[] {
  const out: Finding[] = [
    ...checkAsks(input),
    ...checkNoUnverifiedLine(input),
    ...checkNotCompleted(input),
    ...checkUnverifiedCard(input),
    ...checkCompaction(input),
  ];
  if (totals.tokensOut > 0 && totals.tokensReasoning / totals.tokensOut > 0.7) {
    out.push({
      level: "info",
      code: "heavy-reasoning",
      message: `reasoning is ${Math.round((100 * totals.tokensReasoning) / totals.tokensOut)}% of output tokens`,
      eventIds: [],
    });
  }
  return out;
}
