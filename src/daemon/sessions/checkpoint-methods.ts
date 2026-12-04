import { sessionTurnRuns } from "../../core/session-projections.ts";
import { rewindRow, rowFlags, rowVerifier } from "./rewind-rows.ts";
import { requireSession, type SessionDeps } from "./turns.ts";

export function rewindList(deps: SessionDeps, p: { sessionId: string }) {
  requireSession(deps, p.sessionId);
  const runs = deps.sessions.runIds(p.sessionId);
  if (runs.length === 0) return { sessionId: p.sessionId, checkpoints: [] };
  const turnByRun = new Map(sessionTurnRuns(deps.db, p.sessionId).map((t) => [t.runId, t.turn] as const));
  const placeholders = runs.map(() => "?").join(",");
  const rows = deps.db
    .query(
      `SELECT c.id, c.run_id, c.label, c.irreversible, c.verifier, e.ts, e.seq FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.run_id IN (${placeholders}) ORDER BY c.id DESC`,
    )
    .all(...runs) as { id: number; run_id: string; label: string | null; irreversible: string | null; verifier: string | null; ts: string; seq: number }[];
  const checkpoints = rows
    .filter((r) => !(r.label ?? "").startsWith("PRE_RESTORE_"))
    .map((r) => ({ ...rewindRow(deps.db, turnByRun, r), flags: rowFlags(r.irreversible), verifier: rowVerifier(r.verifier) }));
  return { sessionId: p.sessionId, checkpoints };
}
