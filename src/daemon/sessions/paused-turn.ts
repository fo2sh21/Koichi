import { finishRun } from "../../core/event-log.ts";
import { closeOpenToolCalls } from "../../graph/engine/outcomes.ts";
import type { GraphRunOutcome } from "../../graph/executor.ts";
import type { ActiveTurn, SessionRecord } from "./store.ts";
import { runStatus, type SessionDeps } from "./turns.ts";

/** Whether nobody can answer this paused run: it asked nothing, or it paused again on a question already answered. */
export function pausedForGood(deps: SessionDeps, session: SessionRecord, turn: ActiveTurn): boolean {
  if (turn.stopping || runStatus(deps.db, turn.runId) !== "paused") return false;
  return turn.pendingAsk === null || session.answeredAsks.has(turn.pendingAsk.askId);
}

/** Ends a paused run the way a cancel does; the next message carries its work on by handover. */
export function endPausedRun(deps: SessionDeps, runId: string, payload: Record<string, unknown>, actor: "user" | "kernel"): void {
  try {
    closeOpenToolCalls(deps.db, runId);
    finishRun(deps.db, runId, "run.interrupted", payload, "interrupted", { actor });
  } catch (e) {
    console.error(`paused run ${runId} could not be ended: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function pauseCause(db: SessionDeps["db"], runId: string): { kind?: string; summary?: string } {
  try {
    const row = db
      .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'run.paused' ORDER BY id DESC LIMIT 1")
      .get(runId) as { payload: string } | null;
    if (!row) return {};
    const payload = JSON.parse(row.payload) as Record<string, unknown>;
    const kind = typeof payload["kind"] === "string" && payload["kind"].length > 0 ? payload["kind"] : undefined;
    const summary = typeof payload["summary"] === "string" && payload["summary"].length > 0 ? payload["summary"] : undefined;
    return { ...(kind !== undefined ? { kind } : {}), ...(summary !== undefined ? { summary } : {}) };
  } catch {
    return {};
  }
}

export function releasePausedRun(deps: SessionDeps, turn: ActiveTurn, outcome: GraphRunOutcome): void {
  if (turn.controller.signal.aborted) {
    return endPausedRun(
      deps,
      turn.runId,
      { reason: "interrupted", ...(turn.stoppedByProgram !== undefined ? { program: turn.stoppedByProgram } : {}) },
      "user",
    );
  }
  const why = outcome.driftDetected ? "files-changed" : (outcome.pauseReason ?? "unknown");
  const cause = why === "provider_error" ? pauseCause(deps.db, turn.runId) : {};
  if (cause.kind !== undefined) {
    const detail =
      cause.summary !== undefined
        ? `${cause.summary}; send a message to carry on`
        : "send a message to carry on";
    endPausedRun(deps, turn.runId, { reason: "paused", subReason: cause.kind, detail }, "kernel");
    return;
  }
  endPausedRun(deps, turn.runId, { reason: "paused", subReason: why, detail: "send a message to carry on" }, "kernel");
}
