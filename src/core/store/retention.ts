import type { SqlDb as Database } from "../sqlite.ts";

export const RETENTION_DAYS = 30;

const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;

interface RetentionCandidate {
  id: number;
  run_id: string;
  trigger: string | null;
  verifier: string | null;
}

function verifierFailed(verifier: string | null): boolean {
  if (verifier === null || verifier === undefined) return false;
  try {
    const parsed = JSON.parse(verifier) as { ok?: unknown };
    return typeof parsed === "object" && parsed !== null && parsed.ok === false;
  } catch {
    return false;
  }
}

export function setCheckpointPinned(db: Database, checkpointId: number, pinned: boolean): void {
  const row = db.query("SELECT id, expired_at FROM checkpoints WHERE id = ?").get(checkpointId) as {
    id: number;
    expired_at: string | null;
  } | null;
  if (!row) throw new Error(`checkpoint ${checkpointId} not found`);
  const expired = row.expired_at !== null && row.expired_at !== undefined;
  if (pinned) {
    if (expired) throw new Error(`cannot pin expired checkpoint ${checkpointId}`);
    db.query("UPDATE checkpoints SET pinned = 1 WHERE id = ?").run(checkpointId);
  } else {
    if (expired) return;
    db.query("UPDATE checkpoints SET pinned = 0 WHERE id = ?").run(checkpointId);
  }
}

export function isCheckpointExpired(db: Database, checkpointId: number): boolean {
  const row = db.query("SELECT id, expired_at FROM checkpoints WHERE id = ?").get(checkpointId) as {
    id: number;
    expired_at: string | null;
  } | null;
  if (!row) throw new Error(`checkpoint ${checkpointId} not found`);
  return row.expired_at !== null && row.expired_at !== undefined;
}

export function expireCheckpoints(db: Database, nowMs: number): number {
  return db.transaction(() => {
    const cutoff = new Date(nowMs - RETENTION_MS).toISOString();
    const newestByRun = new Map<string, number>(
      (
        db.query("SELECT run_id, MAX(id) AS id FROM checkpoints GROUP BY run_id").all() as {
          run_id: string;
          id: number;
        }[]
      ).map((r): [string, number] => [r.run_id, r.id]),
    );
    const newestPreRestoreByRun = new Map<string, number>(
      (
        db.query("SELECT run_id, MAX(id) AS id FROM checkpoints WHERE trigger = 'PRE_RESTORE' GROUP BY run_id").all() as {
          run_id: string;
          id: number;
        }[]
      ).map((r): [string, number] => [r.run_id, r.id]),
    );
    const candidates = db.query(
      "SELECT id, run_id, trigger, verifier FROM checkpoints WHERE expired_at IS NULL AND pinned = 0 AND created_at < ?",
    ).all(cutoff) as RetentionCandidate[];
    const nowIso = new Date(nowMs).toISOString();
    let expired = 0;
    for (const c of candidates) {
      if (newestByRun.get(c.run_id) === c.id) continue;
      if (c.trigger === "PRE_RESTORE" && newestPreRestoreByRun.get(c.run_id) === c.id) continue;
      if (verifierFailed(c.verifier)) continue;
      db.query("UPDATE checkpoints SET expired_at = ? WHERE id = ?").run(nowIso, c.id);
      expired++;
    }
    return expired;
  })() as number;
}
