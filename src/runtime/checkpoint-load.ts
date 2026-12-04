import { resolve } from "node:path";
import type { CheckpointManifest } from "../core/checkpoints.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import { readManifest } from "../core/state-dir.ts";
import { rootRealOf } from "../tools/paths.ts";

export interface CheckpointRecord {
  id: number;
  runId: string;
  label: string;
  trigger: string | null;
  treeRef: string | null;
  pinned: boolean;
  expired: boolean;
  verifier: string | null;
  irreversible: string | null;
  card: string | null;
  createdAt: string;
  eventId: number;
  seq: number;
  manifestRef: string | null;
}

interface Row {
  id: number;
  run_id: string;
  label: string;
  trigger: string | null;
  tree_ref: string | null;
  pinned: number;
  expired_at: string | null;
  verifier: string | null;
  irreversible: string | null;
  card: string | null;
  created_at: string;
  event_id: number;
  seq: number;
  payload: string;
}

export const CHECKPOINT_SELECT =
  "SELECT c.id, c.run_id, c.label, c.trigger, c.tree_ref, c.pinned, c.expired_at, c.verifier, c.irreversible, c.card, c.created_at, c.event_id, e.seq, e.payload FROM checkpoints c JOIN events e ON e.id = c.event_id";

function manifestRefOf(payload: string): string | null {
  try {
    const ref = (JSON.parse(payload) as { manifestRef?: unknown }).manifestRef;
    return typeof ref === "string" ? ref : null;
  } catch {
    return null;
  }
}

export function toRecord(r: Row): CheckpointRecord {
  return {
    id: r.id,
    runId: r.run_id,
    label: r.label,
    trigger: r.trigger,
    treeRef: r.tree_ref,
    pinned: r.pinned === 1,
    expired: r.expired_at !== null,
    verifier: r.verifier,
    irreversible: r.irreversible,
    card: r.card,
    createdAt: r.created_at,
    eventId: r.event_id,
    seq: r.seq,
    manifestRef: manifestRefOf(r.payload),
  };
}

export function queryCheckpoints(db: Database, where: string, params: (string | number)[]): CheckpointRecord[] {
  return (db.query(`${CHECKPOINT_SELECT} ${where}`).all(...params) as Row[]).map(toRecord);
}

export function parseCheckpointId(raw: string | undefined, usage: string): number {
  const id = Number(raw);
  if (raw === undefined || !/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) throw new Error(usage);
  return id;
}

export function getCheckpoint(db: Database, id: number): CheckpointRecord {
  const rows = queryCheckpoints(db, "WHERE c.id = ?", [id]);
  if (rows.length === 0) throw new Error(`checkpoint ${id} not found`);
  return rows[0]!;
}

export function checkpointManifest(stateDir: string, c: CheckpointRecord): CheckpointManifest | null {
  if (c.manifestRef === null) return null;
  try {
    return readManifest<CheckpointManifest>(stateDir, c.manifestRef);
  } catch {
    return null;
  }
}

export function sameRoot(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const r = resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

export function projectRootReal(projectRoot: string): string {
  const real = rootRealOf(projectRoot);
  if (real === null) throw new Error(`project root not found: ${projectRoot}`);
  return real;
}

export function belongsTo(stateDir: string, c: CheckpointRecord, rootReal: string): boolean {
  const m = checkpointManifest(stateDir, c);
  return m !== null && sameRoot(m.projectRootReal, rootReal);
}

export function requireProjectCheckpoint(
  db: Database,
  stateDir: string,
  id: number,
  rootReal: string,
): { c: CheckpointRecord; manifest: CheckpointManifest } {
  const c = getCheckpoint(db, id);
  const manifest = checkpointManifest(stateDir, c);
  if (manifest === null) throw new Error(`checkpoint ${id} has no readable manifest`);
  if (!sameRoot(manifest.projectRootReal, rootReal)) {
    throw new Error(`checkpoint ${id} belongs to another project (${manifest.projectRootReal}); pass --project-root`);
  }
  return { c, manifest };
}

export function requireTree(c: CheckpointRecord): string {
  if (c.treeRef === null) throw new Error(`checkpoint ${c.id} has no stored tree (made before store v2)`);
  if (c.expired) throw new Error(`checkpoint ${c.id} has expired; its files may be gone`);
  return c.treeRef;
}

export function sessionOfRun(db: Database, runId: string): { sessionId: string; turn: number } | null {
  const row = db.query("SELECT run_id, turn FROM proj_session_runs WHERE turn_run_id = ? LIMIT 1").get(runId) as {
    run_id: string;
    turn: number;
  } | null;
  return row ? { sessionId: row.run_id, turn: row.turn } : null;
}

export function verifiedElsewhere(db: Database, c: CheckpointRecord): { checkpointId: number; ok: boolean; label: string; command?: string }[] {
  if (c.treeRef === null) return [];
  const rows = db
    .query("SELECT id, verifier FROM checkpoints WHERE tree_ref = ? AND verifier IS NOT NULL AND id != ? ORDER BY id DESC LIMIT 5")
    .all(c.treeRef, c.id) as { id: number; verifier: string }[];
  const out: { checkpointId: number; ok: boolean; label: string; command?: string }[] = [];
  for (const r of rows) {
    try {
      const v = JSON.parse(r.verifier) as { ok?: unknown; label?: unknown; command?: unknown };
      if (typeof v.ok !== "boolean") continue;
      out.push({
        checkpointId: r.id,
        ok: v.ok,
        label: typeof v.label === "string" ? v.label : v.ok ? "PASS" : "FAIL",
        ...(typeof v.command === "string" ? { command: v.command } : {}),
      });
    } catch {}
  }
  return out;
}
