import type { SqlDb as Database } from "../../core/sqlite.ts";
import { appendEvent, finishRun } from "../../core/event-log.ts";
import { findOpenEffectApprovals } from "../../core/open-approvals.ts";
import type { GraphExecutorOptions } from "../../graph/engine/types.ts";
import type { SessionDeps } from "./turns.ts";
import { drainHeld } from "./held-run.ts";
import { extractPendingAsk, runStatus, turnExecBase } from "./turns.ts";
import type { SessionRecord } from "./store.ts";

export function recoverSessions(deps: SessionDeps): void {
  for (const session of deps.sessions.all()) {
    if (session.turn) continue;
    const latest = session.runIds.at(-1);
    if (!latest) continue;
    try {
      for (const runId of session.runIds.slice(0, -1)) sweepStaleRun(deps, session, runId);
    } catch (e) {
      logRecoveryFailure(session.sessionId, e);
    }
    try {
      const status = runStatus(deps.db, latest);
      if (status === "paused") {
        recoverPausedLatest(deps, session, latest);
      } else if (status === "running" || status === "proposed" || status === "approved") {
        endOrphaned(deps.db, latest);
      }
    } catch (e) {
      try {
        if (runStatus(deps.db, latest) !== "paused") endOrphaned(deps.db, latest);
      } catch {}
      logRecoveryFailure(session.sessionId, e);
    }
    drainHeld(deps, session);
  }
}

function logRecoveryFailure(sessionId: string, e: unknown): void {
  console.error(`session recovery failed for ${sessionId}: ${e instanceof Error ? e.message : String(e)}`);
}

function sweepStaleRun(deps: SessionDeps, session: SessionRecord, runId: string): void {
  const status = runStatus(deps.db, runId);
  if (status !== "paused" && status !== "running" && status !== "proposed" && status !== "approved") return;
  if (status === "paused" && runStillReferenced(deps, session, runId)) return;
  endOrphaned(deps.db, runId);
}

function pausedOwnerClientId(deps: SessionDeps, sessionId: string, runId: string): string | undefined {
  try {
    const rows = deps.db
      .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'session.turn_started' ORDER BY seq DESC")
      .all(sessionId) as { payload: string }[];
    for (const row of rows) {
      try {
        const p = JSON.parse(row.payload) as { runId?: unknown; clientId?: unknown };
        if (p.runId !== runId) continue;
        return typeof p.clientId === "string" && p.clientId.length > 0 ? p.clientId : undefined;
      } catch {}
    }
  } catch {}
  return undefined;
}

function recoverPausedLatest(deps: SessionDeps, session: SessionRecord, runId: string): void {
  const pendingAsk = extractPendingAsk(deps.db, runId);
  if (!pendingAsk) {
    endOrphaned(deps.db, runId);
    return;
  }
  let execBase: GraphExecutorOptions | undefined;
  try {
    execBase = turnExecBase(deps, session);
  } catch (e) {
    logRecoveryFailure(session.sessionId, e);
  }
  const clientId = pausedOwnerClientId(deps, session.sessionId, runId);
  const turn = {
    runId,
    controller: new AbortController(),
    phase: "waiting" as const,
    ...(clientId !== undefined ? { clientId } : {}),
    pendingAsk,
    execBase: execBase ?? ({} as GraphExecutorOptions),
    ...(execBase ? {} : { needsExecBase: true }),
    settled: Promise.resolve(),
  };
  session.turn = turn;
}

function runStillReferenced(deps: SessionDeps, session: SessionRecord, runId: string): boolean {
  if (runId === session.sessionId || session.envelopeRun === runId) return true;
  const child = deps.db.query("SELECT 1 AS x FROM runs WHERE parent_run_id = ? LIMIT 1").get(runId);
  if (child) return true;
  const rows = deps.db
    .query("SELECT payload FROM events WHERE run_id <> ? AND kind IN ('session.handover', 'session.rewound', 'session.forked')")
    .all(runId) as { payload: string }[];
  for (const row of rows) {
    try {
      const rec = JSON.parse(row.payload) as Record<string, unknown>;
      if (rec["runId"] === runId || rec["fromRunId"] === runId) return true;
    } catch {}
  }
  return false;
}

function endOrphaned(db: Database, runId: string): void {
  try {
    const events = db
      .query(
        "SELECT id, parent_id, kind, payload FROM events WHERE run_id = ? AND kind IN ('tool.approved', 'tool.result', 'tool.denied', 'unconfirmed_effect') ORDER BY seq ASC",
      )
      .all(runId) as { id: number; parent_id: number | null; kind: string; payload: string }[];
    for (const cand of findOpenEffectApprovals(events)) {
      appendEvent(
        db,
        runId,
        "unconfirmed_effect",
        {
          approvedEventId: cand.id,
          proposalId: cand.proposalId,
          tool: cand.tool,
          effectClass: cand.effectClass,
          reason: "orphan_sweep_in_flight_mutation",
        },
        { parentId: cand.id, actor: "kernel" },
      );
    }
    finishRun(db, runId, "run.interrupted", { reason: "daemon_restart" }, "interrupted", { actor: "kernel" });
  } catch {}
}
