import type { SqlDb as Database } from "../../core/sqlite.ts";

/** Whether the run reached graph setup (a kernel plan.state event was logged). */
export function runWasSetUp(db: Database, runId: string): boolean {
  try {
    const row = db
      .query("SELECT 1 AS one FROM events WHERE run_id = ? AND kind = 'plan.state' AND actor = 'kernel' LIMIT 1")
      .get(runId);
    return row !== null && row !== undefined;
  } catch {
    return true;
  }
}

/** Whether the run left anything a later turn can carry over as handover context. */
export function runCanHandover(db: Database, runId: string): boolean {
  try {
    const row = db
      .query(
        "SELECT 1 AS one FROM events WHERE run_id = ? AND actor = 'kernel' AND kind IN ('plan.state', 'session.handover', 'transcript.append') LIMIT 1",
      )
      .get(runId);
    return row !== null && row !== undefined;
  } catch {
    return true;
  }
}
