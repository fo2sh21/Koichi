import type { SqlDb as Database } from "./sqlite.ts";
import type { ProjectionEvent } from "./projections.ts";
import { ensureSearchShapes } from "./session-search-index.ts";

function parse(payload: string): Record<string, unknown> | null {
  try {
    const p = JSON.parse(payload) as unknown;
    return p !== null && typeof p === "object" ? (p as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function applySessionProjection(db: Database, e: ProjectionEvent): void {
  switch (e.kind) {
    case "session.created": {
      if (e.actor !== "kernel" && e.actor !== "user") return;
      const p = parse(e.payload);
      const projectRoot = p?.projectRoot;
      const mode = p?.mode;
      if (typeof projectRoot !== "string" || projectRoot.length === 0) return;
      if (typeof mode !== "string" || mode.length === 0) return;
      const title = typeof p?.title === "string" && p.title.length > 0 ? (p.title as string) : null;
      const model = typeof p?.model === "string" && p.model.length > 0 ? (p.model as string) : null;
      const effort = typeof p?.effort === "string" && p.effort.length > 0 ? (p.effort as string) : null;
      db.query(
        "INSERT INTO proj_sessions (run_id, project_root, title, mode, model, effort, archived, deleted, created, last_activity, turn_count) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 0)",
      ).run(e.run_id, projectRoot, title, mode, model, effort, e.id, e.id);
      return;
    }
    case "session.renamed": {
      if (e.actor !== "kernel" && e.actor !== "user") return;
      const title = parse(e.payload)?.title;
      if (typeof title !== "string" || title.length === 0) return;
      db.query("UPDATE proj_sessions SET title = ?, last_activity = ? WHERE run_id = ?").run(title, e.id, e.run_id);
      return;
    }
    case "session.archived":
    case "session.unarchived": {
      if (e.actor !== "kernel" && e.actor !== "user") return;
      db.query("UPDATE proj_sessions SET archived = ?, last_activity = ? WHERE run_id = ?").run(
        e.kind === "session.archived" ? 1 : 0,
        e.id,
        e.run_id,
      );
      return;
    }
    case "session.deleted": {
      if (e.actor !== "kernel" && e.actor !== "user") return;
      db.query("UPDATE proj_sessions SET deleted = 1, last_activity = ? WHERE run_id = ?").run(e.id, e.run_id);
      return;
    }
    case "session.mode_changed": {
      if (e.actor !== "kernel" && e.actor !== "user") return;
      const mode = parse(e.payload)?.mode;
      if (typeof mode !== "string" || mode.length === 0) return;
      db.query("UPDATE proj_sessions SET mode = ?, last_activity = ? WHERE run_id = ?").run(mode, e.id, e.run_id);
      return;
    }
    case "session.model_changed": {
      if (e.actor !== "kernel" && e.actor !== "user") return;
      const p = parse(e.payload);
      const model = typeof p?.model === "string" && p.model.length > 0 ? (p.model as string) : null;
      const effort = typeof p?.effort === "string" && p.effort.length > 0 ? (p.effort as string) : null;
      db.query("UPDATE proj_sessions SET model = ?, effort = ?, last_activity = ? WHERE run_id = ?").run(
        model,
        effort,
        e.id,
        e.run_id,
      );
      return;
    }
    case "session.turn_started": {
      if (e.actor !== "kernel" && e.actor !== "user") return;
      const p = parse(e.payload);
      const turnRunId = p?.runId;
      const turn = p?.turn;
      if (typeof turnRunId !== "string" || turnRunId.length === 0) return;
      if (typeof turn !== "number" || !Number.isInteger(turn) || turn < 1) return;
      db.query("INSERT INTO proj_session_runs (run_id, turn_run_id, turn) VALUES (?, ?, ?)").run(e.run_id, turnRunId, turn);
      db.query(
        "UPDATE proj_sessions SET turn_count = max(turn_count, ?), compact_pending = 0, last_activity = ? WHERE run_id = ?",
      ).run(turn, e.id, e.run_id);
      return;
    }
    case "session.turn_ended": {
      if (e.actor !== "kernel" && e.actor !== "user") return;
      db.query("UPDATE proj_sessions SET last_turn_end = ?, last_activity = ? WHERE run_id = ?").run(e.id, e.id, e.run_id);
      return;
    }
    case "session.read": {
      if (e.actor !== "kernel" && e.actor !== "user") return;
      db.query("UPDATE proj_sessions SET last_read = ?, last_activity = ? WHERE run_id = ?").run(e.id, e.id, e.run_id);
      return;
    }
    case "session.exported":
    case "session.rewound": {
      if (e.actor !== "kernel" && e.actor !== "user") return;
      db.query("UPDATE proj_sessions SET last_activity = ? WHERE run_id = ?").run(e.id, e.run_id);
      return;
    }
    case "session.compact_requested": {
      if (e.actor !== "kernel" && e.actor !== "user") return;
      db.query("UPDATE proj_sessions SET compact_pending = 1, last_activity = ? WHERE run_id = ?").run(e.id, e.run_id);
      return;
    }
    case "session.handover": {
      if (e.actor !== "kernel" && e.actor !== "user") return;
      const target = (() => {
        const mine = db
          .query("SELECT run_id FROM proj_sessions WHERE run_id = ?")
          .get(e.run_id) as { run_id: string } | null;
        if (mine) return e.run_id;
        const from = parse(e.payload)?.fromRunId;
        const mapped =
          typeof from === "string" && from !== ""
            ? (db.query("SELECT run_id FROM proj_session_runs WHERE turn_run_id = ?").get(from) as {
                run_id: string;
              } | null)
            : null;
        return mapped?.run_id ?? e.run_id;
      })();
      db.query("UPDATE proj_sessions SET last_activity = ? WHERE run_id = ?").run(e.id, target);
      return;
    }
  }
}

export interface SessionRow {
  session_id: string;
  project_root: string;
  title: string | null;
  mode: string;
  model: string | null;
  effort: string | null;
  archived: number;
  deleted: number;
  created: number;
  last_activity: number;
  last_read: number;
  last_turn_end: number;
  compact_pending: number;
  turn_count: number;
}

const SESSION_COLS =
  "run_id AS session_id, project_root, title, mode, model, effort, archived, deleted, created, last_activity, last_read, last_turn_end, compact_pending, turn_count";

function sessionRow(db: Database, sessionId: string): SessionRow | null {
  return db.query(`SELECT ${SESSION_COLS} FROM proj_sessions WHERE run_id = ?`).get(sessionId) as SessionRow | null;
}

/** A live (non-deleted) session row, or null. */
export function projectedSession(db: Database, sessionId: string): SessionRow | null {
  const row = sessionRow(db, sessionId);
  return row && row.deleted === 0 ? row : null;
}

/** Turn run ids for a session in turn order. */
export function sessionTurnRuns(db: Database, sessionId: string): { runId: string; turn: number }[] {
  return (
    db
      .query("SELECT turn_run_id AS runId, turn FROM proj_session_runs WHERE run_id = ? ORDER BY turn ASC")
      .all(sessionId) as { runId: string; turn: number }[]
  );
}

/** Highest turn number logged for a session, 0 when the session has no turns. */
export function sessionMaxTurn(db: Database, sessionId: string): number {
  const row = db
    .query("SELECT COALESCE(MAX(turn), 0) AS m FROM proj_session_runs WHERE run_id = ?")
    .get(sessionId) as { m: number };
  return row.m;
}

export interface SessionListFilter {
  archived?: boolean;
  limit?: number;
  /** Opaque cursor: the last_activity of the last row on the previous page. */
  before?: string;
  /** Keeps only rows whose project root matches; applied before the page limit. */
  match?: (projectRoot: string) => boolean;
}

const MATCH_CURSOR_PREFIX = "m1.";

function encodeMatchCursor(seen: readonly string[]): string {
  return MATCH_CURSOR_PREFIX + Buffer.from(JSON.stringify(seen), "utf8").toString("base64url");
}

function decodeMatchCursor(cursor: string): string[] | null {
  if (!cursor.startsWith(MATCH_CURSOR_PREFIX)) return null;
  try {
    const value = JSON.parse(Buffer.from(cursor.slice(MATCH_CURSOR_PREFIX.length), "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) return null;
    return value;
  } catch {
    return null;
  }
}

function listMatchedSessions(db: Database, filter: SessionListFilter, limit: number, match: (projectRoot: string) => boolean): { rows: SessionRow[]; next: string | null } {
  const archived = filter.archived;
  let seen = new Set<string>();
  let before: number | null = null;
  if (filter.before !== undefined) {
    const decoded = decodeMatchCursor(filter.before);
    if (decoded !== null) {
      seen = new Set(decoded);
    } else if (/^[0-9]+$/.test(filter.before)) {
      before = Number(filter.before);
    } else {
      throw new Error(`invalid before cursor: ${filter.before}`);
    }
  }
  const params = archived === undefined ? [] : [archived ? 1 : 0];
  const rows = db
    .query(
      `SELECT ${SESSION_COLS}
       FROM proj_sessions WHERE deleted = 0${archived === undefined ? "" : " AND archived = ?"}
       ORDER BY last_activity DESC`,
    )
    .all(...params) as SessionRow[];
  const matching = rows.filter((row) => (before === null || row.last_activity < before) && !seen.has(row.session_id) && match(row.project_root));
  const page = matching.slice(0, limit);
  const next = matching.length > limit ? encodeMatchCursor([...seen, ...page.map((row) => row.session_id)]) : null;
  return { rows: page, next };
}

/** Live sessions, newest activity first. Cost is computed on read, not stored. */
export function listProjectedSessions(db: Database, filter: SessionListFilter): { rows: SessionRow[]; next: string | null } {
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 1000);
  if (filter.match !== undefined) return listMatchedSessions(db, filter, limit, filter.match);
  let before = Number.MAX_SAFE_INTEGER;
  if (filter.before !== undefined) {
    if (!/^[0-9]+$/.test(filter.before)) throw new Error(`invalid before cursor: ${filter.before}`);
    before = Number(filter.before);
  }
  const archived = filter.archived;
  const rows = db
    .query(
      `SELECT ${SESSION_COLS}
       FROM proj_sessions WHERE deleted = 0${archived === undefined ? "" : " AND archived = ?"} AND last_activity < ?
       ORDER BY last_activity DESC LIMIT ?`,
    )
    .all(...(archived === undefined ? [] : [archived ? 1 : 0]), before, limit + 1) as SessionRow[];
  const next = rows.length > limit ? String(rows[limit - 1].last_activity) : null;
  return { rows: rows.slice(0, limit), next };
}

/** Sum of cost_usd over the session's turn runs. Computed on read; nothing is stored. */
export function sessionCost(db: Database, sessionId: string): number {
  const row = db
    .query(
      "SELECT COALESCE(SUM(e.cost_usd), 0) AS c FROM events e JOIN proj_session_runs r ON r.turn_run_id = e.run_id WHERE r.run_id = ?",
    )
    .get(sessionId) as { c: number | null };
  return row.c ?? 0;
}

/** A session is unread when a turn ended after its last read mark. */
export function sessionUnread(row: SessionRow | null): boolean {
  return row !== null && row.last_turn_end > row.last_read;
}

/** Token and cost totals over a session's control and turn runs. */
export function sessionUsage(db: Database, sessionId: string): { input: number; output: number; cost: number; cached: number } {
  const runIds = [sessionId, ...sessionTurnRuns(db, sessionId).map((t) => t.runId)];
  const marks = runIds.map(() => "?").join(",");
  const row = db
    .query(
      `SELECT COALESCE(SUM(tokens_in), 0) AS i, COALESCE(SUM(tokens_out), 0) AS o, COALESCE(SUM(cost_usd), 0) AS c FROM events WHERE run_id IN (${marks})`,
    )
    .get(...runIds) as { i: number | null; o: number | null; c: number | null };
  const cache = db
    .query(
      `SELECT COALESCE(SUM(json_extract(payload, '$.usage.cacheReadTokens')), 0) AS r FROM events WHERE kind = 'model.response' AND run_id IN (${marks})`,
    )
    .get(...runIds) as { r: number | null };
  return { input: row.i ?? 0, output: row.o ?? 0, cost: row.c ?? 0, cached: cache.r ?? 0 };
}

/** Reviewer verdict totals over a session's control and turn runs. Computed on read; nothing is stored. */
export function sessionReviews(
  db: Database,
  sessionId: string,
): { count: number; cached: number; input: number; output: number } {
  const runIds = [sessionId, ...sessionTurnRuns(db, sessionId).map((t) => t.runId)];
  const marks = runIds.map(() => "?").join(",");
  const row = db
    .query(
      `SELECT COUNT(*) AS c, COALESCE(SUM(CASE WHEN json_extract(payload, '$.cacheHit') = 1 THEN 1 ELSE 0 END), 0) AS h, COALESCE(SUM(tokens_in), 0) AS i, COALESCE(SUM(tokens_out), 0) AS o FROM events WHERE kind = 'approval.reviewed' AND run_id IN (${marks})`,
    )
    .get(...runIds) as { c: number | null; h: number | null; i: number | null; o: number | null };
  return { count: row.c ?? 0, cached: row.h ?? 0, input: row.i ?? 0, output: row.o ?? 0 };
}

export function ensureSessionColumns(db: Database): void {
  const cols = db.query("PRAGMA table_info(proj_sessions)").all() as { name: string }[];
  for (const col of ["last_read", "last_turn_end", "compact_pending"]) {
    if (!cols.some((c) => c.name === col)) db.exec(`ALTER TABLE proj_sessions ADD COLUMN ${col} INTEGER NOT NULL DEFAULT 0`);
  }
  ensureSearchShapes(db);
}
