import type { SqlDb as Database } from "../../core/sqlite.ts";
import { finishRun } from "../../core/event-log.ts";
import type { SessionDeps } from "./turns.ts";
import { extractPendingAsk, runStatus, turnExecBase } from "./turns.ts";

export function recoverSessions(deps: SessionDeps): void {
  for (const session of deps.sessions.all()) {
    if (session.turn) continue;
    const latest = session.runIds.at(-1);
    if (!latest) continue;
    const status = runStatus(deps.db, latest);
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
  }
}

function endOrphaned(db: Database, runId: string): void {
  try {
    finishRun(db, runId, "run.interrupted", { reason: "daemon_restart" }, "interrupted", { actor: "kernel" });
  } catch {}
}
