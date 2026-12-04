import { existsSync } from "node:fs";
import type { SqlDb as Database } from "../sqlite.ts";
import { appendEvent, openLog, withEventTransaction } from "../event-log.ts";
import { acquireWorkspaceLease, releaseWorkspaceLease } from "../lease.ts";
import { deleteJournal, listJournalsLenient, type RestoreJournal } from "./restore-journal.ts";
import { recoverJournal, type RecoveryOutcome } from "./restore-recover.ts";
import { appendRestoreClosingEvents, parseClosingMeta } from "./restore-close.ts";

function hasJournalEvent(db: Database, kind: string, journalId: string): boolean {
  const row = db
    .query("SELECT 1 AS hit FROM events WHERE kind = ? AND json_extract(payload, '$.journalId') = ? LIMIT 1")
    .get(kind, journalId) as { hit: number } | null;
  return row !== null;
}

function hasCompResolution(db: Database, runId: string, journalId: string, targetSeq: number): boolean {
  const row = db
    .query(
      "SELECT 1 AS hit FROM events WHERE run_id = ? AND kind IN ('compensation.succeeded','compensation.failed','unconfirmed_effect') AND json_extract(payload, '$.journalId') = ? AND json_extract(payload, '$.targetSeq') = ? LIMIT 1",
    )
    .get(runId, journalId, targetSeq) as { hit: number } | null;
  return row !== null;
}

function closeCompleted(db: Database, stateDir: string, j: RestoreJournal): boolean {
  const meta = parseClosingMeta(j.meta);
  if (!meta) {
    console.error(`restore journal ${j.id}: closing meta unusable, left in place`);
    return false;
  }
  if (!hasJournalEvent(db, "rollback.completed", j.id)) {
    appendRestoreClosingEvents(db, j);
  }
  const pending = meta.compensations.filter((c) => !hasCompResolution(db, c.runId, j.id, c.seq));
  if (pending.length > 0) {
    withEventTransaction(db, () => {
      for (const c of pending) {
        if (hasCompResolution(db, c.runId, j.id, c.seq)) continue;
        appendEvent(
          db,
          c.runId,
          "unconfirmed_effect",
          { reason: "compensation_not_run_after_crash", targetSeq: c.seq, journalId: j.id },
          { actor: "kernel" },
        );
      }
    });
  }
  deleteJournal(stateDir, j.id);
  return true;
}

function closeAbandoned(
  db: Database,
  stateDir: string,
  j: RestoreJournal,
  outcome: { action: "abandoned"; touched: boolean },
): void {
  if (!hasJournalEvent(db, "restore.abandoned", j.id)) {
    appendEvent(db, j.runId, "restore.abandoned", { journalId: j.id, touched: outcome.touched }, { actor: "kernel" });
  }
  deleteJournal(stateDir, j.id);
}

function closeConflict(db: Database, j: RestoreJournal, outcome: { action: "conflict"; paths: string[] }): void {
  if (!hasJournalEvent(db, "restore.conflict", j.id)) {
    appendEvent(db, j.runId, "restore.conflict", { journalId: j.id, paths: outcome.paths }, { actor: "kernel" });
  }
}

export function recoverRestoreJournals(
  db: Database,
  stateDir: string,
): Array<{ journalId: string; outcome: RecoveryOutcome["action"] }> {
  const { journals, invalid } = listJournalsLenient(stateDir);
  for (const name of invalid) {
    console.error(`invalid restore journal ${name}: left in place`);
  }
  const out: Array<{ journalId: string; outcome: RecoveryOutcome["action"] }> = [];
  for (const j of journals) {
    let lease: ReturnType<typeof acquireWorkspaceLease> | null = null;
    try {
      lease = acquireWorkspaceLease(db, j.runId, [j.rootReal], { stateDir });
    } catch (e) {
      console.error(`restore journal ${j.id}: lease unavailable, left in place: ${e instanceof Error ? e.message : String(e)}`);
      continue;
    }
    try {
      const outcome = recoverJournal(stateDir, j);
      if (outcome.action === "completed") {
        if (!closeCompleted(db, stateDir, j)) continue;
      } else if (outcome.action === "abandoned") {
        closeAbandoned(db, stateDir, j, outcome);
      } else {
        closeConflict(db, j, outcome);
      }
      out.push({ journalId: j.id, outcome: outcome.action });
    } catch (e) {
      console.error(`restore journal ${j.id}: recovery failed, left in place: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      try {
        releaseWorkspaceLease(db, j.runId, lease);
      } catch {}
    }
  }
  return out;
}

export function recoverRestoreJournalsForPath(dbPath: string, stateDir: string): void {
  if (!existsSync(dbPath)) return;
  let db: ReturnType<typeof openLog> | null = null;
  try {
    db = openLog(dbPath);
    recoverRestoreJournals(db, stateDir);
  } catch (e) {
    console.error(`restore recovery failed for ${dbPath}: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    try {
      db?.close();
    } catch {}
  }
}
