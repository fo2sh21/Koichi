import { appendEvent, budgetWindowStatus } from "../../core/event-log.ts";
import { decideLevel, isWindowTight, levelAfterCompaction } from "../../context/governor.ts";
import type { Provider } from "../../providers/types.ts";
import { runCompaction, type CompactionRun } from "./compact-run.ts";
import { checkGovernor, governorConfig, resetGovernorStretch, transcriptMark } from "./governor-check.ts";
import { handleBreakerTrigger, markDistinctProgress, runWithInactivityTimeout } from "./guards.ts";
import { WatchdogTimeoutError } from "./log-retry.ts";
import { failRunWithReason, saveCursorAndPause } from "./outcomes.ts";
import { ProviderTurnError } from "./provider-turn.ts";
import type { RunContext } from "./run-context.ts";
import type { CursorFrame, GraphRunOutcome } from "./types.ts";

function stop(rc: RunContext, reason: string, summary: string, detail: Record<string, unknown>, cursor: string | null, frames: CursorFrame[]): GraphRunOutcome {
  if (rc.desugared.tier === "auto") return failRunWithReason(rc, reason, summary, null, typeof detail.kind === "string" ? detail.kind : undefined);
  return saveCursorAndPause(rc, reason, { summary, ...detail }, cursor, frames, null);
}

const forcedCompaction = new WeakSet<RunContext>();

function warnWindowTight(rc: RunContext, nodeId: string, tokens: number, soonTokens: number): void {
  const seen = rc.db.query("SELECT 1 FROM events WHERE run_id = ? AND kind = 'governor.window_tight' LIMIT 1").get(rc.runId);
  if (seen) return;
  appendEvent(rc.db, rc.runId, "governor.window_tight", { nodeId, tokens, soonTokens }, { actor: "kernel" });
}

export async function governBeforeTurn(
  rc: RunContext,
  provider: Provider,
  nodeId: string,
  cursor: string | null,
  frames: CursorFrame[],
): Promise<GraphRunOutcome | null> {
  const check = checkGovernor(rc);
  const forced = rc.opts.forceCompaction === true && !forcedCompaction.has(rc);
  if (forced) forcedCompaction.add(rc);
  // A forced compaction runs the existing compactor one level deep even when the
  // governor is quiet; afterwards the normal level math applies to real token counts.
  const level = forced ? 2 : check.compactLevel;
  if (level === 0) return null;
  const cfg = governorConfig(rc);
  let run: CompactionRun;
  try {
    run = await runWithInactivityTimeout(
      rc,
      `compaction(${nodeId})`,
      (signal) => runCompaction(rc, provider, nodeId, level, cfg, signal, check.tokens),
      { freshWindow: true },
    );
  } catch (e) {
    if (e instanceof WatchdogTimeoutError) {
      return handleBreakerTrigger(rc, "no_progress", e.message, { nodeId, reason: e.message }, cursor, frames);
    }
    if (e instanceof ProviderTurnError) {
      const detail = { nodeId, kind: e.error.kind, ...(e.error.status !== undefined ? { status: e.error.status } : {}) };
      return stop(rc, "provider_error", e.message, detail, cursor, frames);
    }
    throw e;
  }
  if (!run.ok) {
    if (budgetWindowStatus(rc.db, rc.runId, { notifyOnly: rc.opts.notifyOnly }).shouldPause) return null;
    return stop(rc, "context_overflow", `summary failed after ${run.attempts.length} attempts`, { nodeId, attempts: run.attempts }, cursor, frames);
  }
  if (run.result.underTarget && run.result.steps.length === 0) rc.governorPending = 0;
  const emptyMark = run.result.steps.length === 0 && !run.result.underTarget ? transcriptMark(rc) : null;
  rc.emptyCompactionMark = emptyMark;
  if (emptyMark !== null) appendEvent(rc.db, rc.runId, "governor.compaction_empty", { nodeId, mark: emptyMark }, { actor: "kernel" });
  if (run.result.steps.length > 0) {
    markDistinctProgress(rc);
    resetGovernorStretch(rc);
  }
  if (run.result.steps.some((s) => s.strategy === "summarize")) rc.observations.length = 0;
  const after = decideLevel(cfg, run.result.tokens, 0).level;
  if (after === 3) {
    return stop(rc, "context_overflow", `context still at ${run.result.tokens} tokens after compaction`, { nodeId, tokens: run.result.tokens }, cursor, frames);
  }
  if (isWindowTight(cfg, run.result.tokens)) warnWindowTight(rc, nodeId, run.result.tokens, cfg.soonTokens!);
  // Levels still exceeded after a compaction must not refire every turn.
  rc.governorFired = levelAfterCompaction(cfg, run.result.tokens);
  return null;
}
