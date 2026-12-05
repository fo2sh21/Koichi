import { existsSync } from "node:fs";
import { parse } from "node:path";
import type { SqlDb as Database } from "../sqlite.ts";
import { appendEvent, openLog, withEventTransaction } from "../event-log.ts";
import { acquireWorkspaceLease, releaseWorkspaceLease } from "../lease.ts";
import { deleteJournal, journalKind, listJournalsLenient, type RestoreJournal } from "./restore-journal.ts";
import { recoverJournal, type RecoveryOutcome } from "./restore-recover.ts";
import { appendRestoreClosingEvents, parseClosingMeta } from "./restore-close.ts";
import { parseRollbackMeta, type RollbackJournalMeta } from "./rollback-journal.ts";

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

function hasRollbackCompResolution(
  db: Database,
  runId: string,
  targetSeq: number,
  afterEventId: number,
): boolean {
  const row = db
    .query(
      "SELECT 1 AS hit FROM events WHERE run_id = ? AND id > ? AND kind IN ('compensation.succeeded','compensation.failed','unconfirmed_effect') AND json_extract(payload, '$.targetSeq') = ? LIMIT 1",
    )
    .get(runId, afterEventId, targetSeq) as { hit: number } | null;
  return row !== null;
}

function closeRollbackCompleted(db: Database, stateDir: string, j: RestoreJournal, meta: RollbackJournalMeta): void {
  const closed = hasJournalEvent(db, "rollback.completed", j.id);
  if (!closed) {
    const late = db
      .query("SELECT 1 AS hit FROM events WHERE run_id = ? AND seq > ? AND kind IN ('tool.result','unconfirmed_effect') LIMIT 1")
      .get(meta.runId, meta.plannedThroughSeq) as { hit: number } | null;
    if (late) {
      if (!hasJournalEvent(db, "rollback.blocked", j.id)) {
        appendEvent(
          db,
          meta.runId,
          "rollback.blocked",
          { checkpointId: meta.checkpointId, reason: "late_write_during_rollback", journalId: j.id },
          { actor: "kernel" },
        );
      }
      deleteJournal(stateDir, j.id);
      return;
    }
  }
  const preRestoreRow = db.query("SELECT event_id FROM checkpoints WHERE id = ?").get(meta.preRestoreCheckpointId) as {
    event_id: number;
  } | null;
  const afterEventId = preRestoreRow ? preRestoreRow.event_id : 0;
  withEventTransaction(db, () => {
    if (!closed) {
      appendEvent(
        db,
        meta.runId,
        "checkpoint.restored",
        { checkpointId: meta.checkpointId, label: meta.label, restoredCount: meta.restoredPathHashes.length, journalId: j.id },
        { actor: "kernel" },
      );
      appendEvent(
        db,
        meta.runId,
        "rollback.completed",
        {
          checkpointId: meta.checkpointId,
          rolledBackAfterSeq: meta.rolledBackAfterSeq,
          preRestoreCheckpointId: meta.preRestoreCheckpointId,
          preRestoreEventSeq: meta.preRestoreEventSeq,
          restoredPathHashes: meta.restoredPathHashes,
          ...(meta.restoredPosts ? { restoredPosts: meta.restoredPosts } : {}),
          journalId: j.id,
        },
        { actor: "kernel" },
      );
    }
    for (const c of meta.compensations) {
      if (hasRollbackCompResolution(db, c.runId, c.seq, afterEventId)) continue;
      appendEvent(
        db,
        c.runId,
        "unconfirmed_effect",
        { reason: "compensation_not_run_after_crash", targetSeq: c.seq, journalId: j.id },
        { actor: "kernel" },
      );
    }
  });
  deleteJournal(stateDir, j.id);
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

function closeConflict(db: Database, stateDir: string, j: RestoreJournal, outcome: { action: "conflict"; paths: string[] }): void {
  if (!hasJournalEvent(db, "restore.conflict", j.id)) {
    appendEvent(db, j.runId, "restore.conflict", { journalId: j.id, paths: outcome.paths }, { actor: "kernel" });
  }
  deleteJournal(stateDir, j.id);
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
    if (!existsSync(j.rootReal) && existsSync(parse(j.rootReal).root)) {
      console.error(`restore journal ${j.id}: project folder ${j.rootReal} was deleted, journal dropped`);
      try {
        closeAbandoned(db, stateDir, j, { action: "abandoned", touched: j.state !== "prepared" });
      } catch {
        deleteJournal(stateDir, j.id);
      }
      out.push({ journalId: j.id, outcome: "abandoned" });
      continue;
    }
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
        if (journalKind(j.meta) === "rollback") {
          const meta = parseRollbackMeta(j.meta);
          if (!meta) {
            console.error(`restore journal ${j.id}: rollback meta unusable, left in place`);
            continue;
          }
          closeRollbackCompleted(db, stateDir, j, meta);
        } else if (!closeCompleted(db, stateDir, j)) {
          continue;
        }
      } else if (outcome.action === "abandoned") {
        closeAbandoned(db, stateDir, j, outcome);
      } else {
        closeConflict(db, stateDir, j, outcome);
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
