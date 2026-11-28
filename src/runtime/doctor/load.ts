import type { SqlDb as Database } from "../../core/sqlite.ts";
import type { LogEvent } from "../../core/event-log.ts";
import { unscrubHomeDir } from "../../core/checkpoint-multipath.ts";
import { resolve } from "node:path";

export class DoctorUsageError extends Error {}

export interface DoctorTarget {
  sessionId: string | null;
  runIds: string[];
}

export interface SessionMeta {
  sessionId: string;
  title: string | null;
  projectRoot: string;
  model: string | null;
  turns: number;
}

function samePath(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  if (process.platform === "win32") return ra.toLowerCase() === rb.toLowerCase();
  return ra === rb;
}

export function latestSessionId(db: Database, projectRoot: string): string | null {
  let rows: { run_id: string; project_root: string }[];
  try {
    rows = db
      .query("SELECT run_id, project_root FROM proj_sessions ORDER BY last_activity DESC")
      .all() as { run_id: string; project_root: string }[];
  } catch {
    return null;
  }
  for (const r of rows) {
    try {
      if (samePath(unscrubHomeDir(r.project_root), projectRoot)) return r.run_id;
    } catch {
      continue;
    }
  }
  return null;
}

function turnRunIds(db: Database, sessionId: string): string[] {
  try {
    const rows = db
      .query("SELECT turn_run_id FROM proj_session_runs WHERE run_id = ? ORDER BY turn ASC")
      .all(sessionId) as { turn_run_id: string }[];
    return rows.map((r) => r.turn_run_id);
  } catch {
    return [];
  }
}

export function resolveTarget(db: Database, id: string | undefined, projectRoot: string): DoctorTarget {
  if (id !== undefined) {
    const sess = db.query("SELECT run_id FROM proj_sessions WHERE run_id = ?").get(id) as {
      run_id: string;
    } | null;
    if (sess) return { sessionId: id, runIds: [id, ...turnRunIds(db, id)] };
    const run = db.query("SELECT id FROM runs WHERE id = ?").get(id) as { id: string } | null;
    if (run) return { sessionId: null, runIds: [id] };
    throw new DoctorUsageError(`unknown session or run: ${id}`);
  }
  const latest = latestSessionId(db, projectRoot);
  if (!latest) throw new DoctorUsageError(`no session for folder: ${projectRoot}`);
  return { sessionId: latest, runIds: [latest, ...turnRunIds(db, latest)] };
}

export function readEventsByRun(db: Database, runIds: string[]): Map<string, LogEvent[]> {
  const out = new Map<string, LogEvent[]>();
  for (const id of runIds) out.set(id, []);
  if (runIds.length === 0) return out;
  const marks = runIds.map(() => "?").join(",");
  const rows = db
    .query(`SELECT * FROM events WHERE run_id IN (${marks}) ORDER BY run_id ASC, seq ASC`)
    .all(...runIds) as LogEvent[];
  for (const e of rows) {
    const list = out.get(e.run_id);
    if (list) list.push(e);
  }
  return out;
}

export function readRunStatuses(db: Database, runIds: string[]): Map<string, string> {
  const out = new Map<string, string>();
  if (runIds.length === 0) return out;
  const marks = runIds.map(() => "?").join(",");
  const rows = db.query(`SELECT id, status FROM runs WHERE id IN (${marks})`).all(...runIds) as {
    id: string;
    status: string;
  }[];
  for (const r of rows) out.set(r.id, r.status);
  return out;
}

export function readSessionMeta(db: Database, sessionId: string): SessionMeta | null {
  let row: { title: string | null; project_root: string; model: string | null } | null = null;
  try {
    row = db
      .query("SELECT title, project_root, model FROM proj_sessions WHERE run_id = ?")
      .get(sessionId) as { title: string | null; project_root: string; model: string | null } | null;
  } catch {
    row = null;
  }
  if (!row) return null;
  return { sessionId, title: row.title, projectRoot: unscrubHomeDir(row.project_root), model: row.model, turns: turnRunIds(db, sessionId).length };
}
