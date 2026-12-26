import type { SqlDb as Database } from "../core/sqlite.ts";

export function pauseAskId(proposalId: number | null, pauseEventId: number, repeated: boolean): string {
  if (proposalId === null) return `e${pauseEventId}`;
  return repeated ? `p${proposalId}-${pauseEventId}` : `p${proposalId}`;
}

function earlierPause(db: Database, runId: string, pauseEventId: number, proposalId: number): boolean {
  try {
    return (
      db
        .query(
          `SELECT 1 AS x FROM events
           WHERE run_id = ? AND kind = 'run.paused' AND parent_id = ? AND id < ?
             AND json_extract(payload, '$.reason') IN ('awaiting-ask', 'awaiting-amendment')
           LIMIT 1`,
        )
        .get(runId, proposalId, pauseEventId) !== null
    );
  } catch {
    return false;
  }
}

export function askIdAtPause(db: Database, runId: string, pauseEventId: number): string | null {
  try {
    const row = db
      .query("SELECT id, parent_id FROM events WHERE id = ? AND run_id = ? AND kind = 'run.paused'")
      .get(pauseEventId, runId) as { id: number; parent_id: number | null } | null;
    if (!row) return null;
    const repeated = row.parent_id !== null && earlierPause(db, runId, row.id, row.parent_id);
    return pauseAskId(row.parent_id, row.id, repeated);
  } catch {
    return null;
  }
}

export function askIdBeforeRow(db: Database, runId: string, rowId: number): string | null {
  try {
    const row = db
      .query(
        `SELECT id FROM events
         WHERE run_id = ? AND kind = 'run.paused' AND id < ?
           AND json_extract(payload, '$.reason') IN ('awaiting-ask', 'awaiting-amendment')
         ORDER BY id DESC LIMIT 1`,
      )
      .get(runId, rowId) as { id: number } | null;
    if (!row) return null;
    return askIdAtPause(db, runId, row.id);
  } catch {
    return null;
  }
}
