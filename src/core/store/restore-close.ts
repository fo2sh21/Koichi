import { join } from "node:path";
import type { SqlDb as Database } from "../sqlite.ts";
import { appendEvent, withEventTransaction } from "../event-log.ts";
import { hashCanonicalPath } from "../../tools/contracts.ts";
import type { RestoreJournal } from "./restore-journal.ts";

export interface RestoreClosingRun {
  runId: string;
  rolledBackAfterSeq: number;
}

export interface RestoreClosingComp {
  runId: string;
  seq: number;
}

export interface RestoreClosingMeta {
  sessionId: string;
  checkpointId: number;
  preRestoreCheckpointId: number;
  preRestoreEventSeq: number;
  runs: RestoreClosingRun[];
  compensations: RestoreClosingComp[];
  flags: unknown[];
  mode?: "files";
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

export function parseClosingMeta(meta: unknown): RestoreClosingMeta | null {
  if (!isRecord(meta)) return null;
  if (meta.kind !== undefined && meta.kind !== "rewind") return null;
  if (typeof meta.sessionId !== "string") return null;
  if (typeof meta.checkpointId !== "number" || !Number.isInteger(meta.checkpointId)) return null;
  if (typeof meta.preRestoreCheckpointId !== "number" || !Number.isInteger(meta.preRestoreCheckpointId)) return null;
  if (typeof meta.preRestoreEventSeq !== "number" || !Number.isInteger(meta.preRestoreEventSeq)) return null;
  if (!Array.isArray(meta.runs)) return null;
  if (!Array.isArray(meta.compensations)) return null;
  const runs: RestoreClosingRun[] = [];
  for (const r of meta.runs) {
    if (!isRecord(r) || typeof r.runId !== "string" || typeof r.rolledBackAfterSeq !== "number") return null;
    runs.push({ runId: r.runId, rolledBackAfterSeq: r.rolledBackAfterSeq });
  }
  const compensations: RestoreClosingComp[] = [];
  for (const c of meta.compensations) {
    if (!isRecord(c) || typeof c.runId !== "string" || typeof c.seq !== "number" || !Number.isInteger(c.seq)) return null;
    compensations.push({ runId: c.runId, seq: c.seq });
  }
  return {
    sessionId: meta.sessionId,
    checkpointId: meta.checkpointId,
    preRestoreCheckpointId: meta.preRestoreCheckpointId,
    preRestoreEventSeq: meta.preRestoreEventSeq,
    runs,
    compensations,
    flags: Array.isArray(meta.flags) ? meta.flags : [],
    ...(meta.mode === "files" ? { mode: "files" as const } : {}),
  };
}

export function journalRestoredPaths(j: RestoreJournal): string[] {
  return j.ops.flatMap((op) => (op.kind === "rename" ? [op.from, op.path] : [op.path]).map((rel) => join(j.rootReal, ...rel.split("/"))));
}

export function appendRestoreClosingEvents(db: Database, j: RestoreJournal): string[] {
  const meta = parseClosingMeta(j.meta);
  if (!meta) throw new Error(`restore journal ${j.id} has no usable closing meta`);
  const row = db
    .query("SELECT c.run_id, c.label, c.tree_ref, e.seq, e.id AS event_id FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.id = ?")
    .get(meta.checkpointId) as { run_id: string; label: string; tree_ref: string | null; seq: number; event_id: number } | null;
  if (!row || !row.tree_ref) throw new Error(`restore target checkpoint ${meta.checkpointId} not found`);
  const restoredPaths = journalRestoredPaths(j);
  const restoredPathHashes = restoredPaths.map((p) => hashCanonicalPath(p));
  withEventTransaction(db, () => {
    for (const t of meta.runs) {
      appendEvent(
        db,
        t.runId,
        "checkpoint.restored",
        { checkpointId: meta.checkpointId, label: row.label, restoredCount: restoredPaths.length, journalId: j.id },
        { actor: "kernel" },
      );
      appendEvent(
        db,
        t.runId,
        "rollback.completed",
        {
          checkpointId: meta.checkpointId,
          rolledBackAfterSeq: t.rolledBackAfterSeq,
          preRestoreCheckpointId: meta.preRestoreCheckpointId,
          ...(t.runId === row.run_id ? { preRestoreEventSeq: meta.preRestoreEventSeq } : {}),
          restoredPathHashes,
          targetTreeRef: row.tree_ref,
          journalId: j.id,
        },
        { actor: "kernel" },
      );
    }
    appendEvent(
      db,
      meta.sessionId,
      meta.mode === "files" ? "session.files_restored" : "session.rewound",
      {
        checkpointId: meta.checkpointId,
        runId: row.run_id,
        cutSeq: row.seq,
        cutEventId: row.event_id,
        restoredPaths,
        journalId: j.id,
        preRestoreCheckpointId: meta.preRestoreCheckpointId,
        ...(meta.flags.length > 0 ? { flags: meta.flags } : {}),
      },
      { actor: "kernel" },
    );
  });
  return restoredPaths;
}
