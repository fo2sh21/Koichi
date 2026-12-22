import type { SqlDb as Database } from "../../core/sqlite.ts";
import { appendEvent, finishRun } from "../../core/event-log.ts";
import { findOpenEffectApprovals } from "../../core/open-approvals.ts";
import type { SessionDeps } from "./turns.ts";
import { extractPendingAsk, runStatus, turnExecBase } from "./turns.ts";

export function recoverSessions(deps: SessionDeps): void {
  for (const session of deps.sessions.all()) {
    if (session.turn) continue;
    const latest = session.runIds.at(-1);
    if (!latest) continue;
    const status = runStatus(deps.db, latest);
    try {
      if (status === "paused") {
        const pendingAsk = extractPendingAsk(deps.db, latest);
        if (pendingAsk) {
          session.turn = {
            runId: latest,
            controller: new AbortController(),
            phase: "waiting",
            pendingAsk,
            execBase: turnExecBase(deps, session),
            settled: Promise.resolve(),
          };
        } else {
          endOrphaned(deps.db, latest);
        }
      } else if (status === "running" || status === "proposed" || status === "approved") {
        endOrphaned(deps.db, latest);
      }
    } catch (e) {
      endOrphaned(deps.db, latest);
      console.error(`session recovery failed for ${session.sessionId}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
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
