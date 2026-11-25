import type { SqlDb as Database } from "./sqlite.ts";

export interface ProjectionEvent {
  id: number;
  run_id: string;
  seq: number;
  actor: string;
  kind: string;
  payload: string;
}

export interface BudgetWindowRow {
  base_steps: number;
  base_tokens: number;
  base_cost: number;
  win_max_steps: number | null;
  win_tokens_set: number;
  win_max_tokens: number | null;
  win_cost_set: number;
  win_max_cost: number | null;
  notify_only: number | null;
  last_reset_seq: number;
  watch_seq: number;
  turns_since_watch: number;
  win_steps_set: number;
}

const BUDGET_DEFAULTS: BudgetWindowRow = {
  base_steps: 0,
  base_tokens: 0,
  base_cost: 0,
  win_max_steps: null,
  win_tokens_set: 0,
  win_max_tokens: null,
  win_cost_set: 0,
  win_max_cost: null,
  notify_only: null,
  last_reset_seq: -1,
  watch_seq: -1,
  turns_since_watch: 0,
  win_steps_set: 0,
};

const PROJECTION_TABLES = ["proj_policy", "proj_constraints", "proj_touched", "proj_rollbacks", "proj_budget_window", "proj_transcript", "proj_grants", "proj_sessions", "proj_session_runs"];

const TRANSCRIPT_SOURCES = new Set(["user", "model", "tool", "external", "harness", "project_file"]);

function parse(payload: string): Record<string, unknown> | null {
  try {
    const p = JSON.parse(payload) as unknown;
    return p !== null && typeof p === "object" ? (p as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function insertTranscriptItems(db: Database, runId: string, seq: number, items: readonly unknown[]): void {
  const ins = db.query(
    "INSERT OR IGNORE INTO proj_transcript (run_id, seq, idx, role, item_kind, source, tool_call_id, blob_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  for (const raw of items) {
    const m = raw as Record<string, unknown>;
    if (typeof m.idx !== "number" || typeof m.role !== "string" || typeof m.itemKind !== "string") continue;
    if (typeof m.source !== "string" || !TRANSCRIPT_SOURCES.has(m.source) || typeof m.blobRef !== "string") continue;
    ins.run(runId, seq, m.idx, m.role, m.itemKind, m.source, typeof m.toolCallId === "string" ? m.toolCallId : null, m.blobRef);
  }
}

function ensureBudgetRow(db: Database, runId: string): void {
  db.query("INSERT OR IGNORE INTO proj_budget_window (run_id) VALUES (?)").run(runId);
}

export function applyProjections(db: Database, e: ProjectionEvent): void {
  switch (e.kind) {
    case "grant.recorded": {
      if (e.actor !== "user") return;
      const p = parse(e.payload);
      const scope = p?.scope;
      const tool = p?.tool;
      const grantKey = p?.grantKey;
      const argHash = p?.argHash;
      const taint = p?.taint;
      const registryVersion = p?.registryVersion;
      if (scope !== "once" && scope !== "run" && scope !== "project") return;
      if (typeof tool !== "string" || tool.length === 0) return;
      if (typeof grantKey !== "string" || grantKey.length === 0) return;
      if (typeof registryVersion !== "string" || registryVersion.length === 0) return;
      if (typeof taint !== "boolean") return;
      if (scope === "once") {
        if (typeof argHash !== "string" || argHash.length === 0) return;
      } else if (argHash !== undefined && typeof argHash !== "string") return;
      db.query(
        "INSERT INTO proj_grants (event_id, run_id, kind, scope, tool, grant_key, arg_hash, taint, registry_version, revoked, used) VALUES (?, ?, 'grant', ?, ?, ?, ?, ?, ?, 0, 0)",
      ).run(e.id, e.run_id, scope, tool, grantKey, argHash ?? null, taint ? 1 : 0, registryVersion);
      return;
    }
    case "grant.denied": {
      if (e.actor !== "user") return;
      const p = parse(e.payload);
      const tool = p?.tool;
      const grantKey = p?.grantKey;
      const argHash = p?.argHash;
      const registryVersion = p?.registryVersion;
      if (typeof tool !== "string" || tool.length === 0) return;
      if (typeof grantKey !== "string" || grantKey.length === 0) return;
      if (typeof argHash !== "string" || argHash.length === 0) return;
      if (typeof registryVersion !== "string" || registryVersion.length === 0) return;
      db.query(
        "INSERT INTO proj_grants (event_id, run_id, kind, scope, tool, grant_key, arg_hash, taint, registry_version, revoked, used) VALUES (?, ?, 'denial', NULL, ?, ?, ?, 0, ?, 0, 0)",
      ).run(e.id, e.run_id, tool, grantKey, argHash, registryVersion);
      return;
    }
    case "grant.revoked": {
      if (e.actor !== "user") return;
      const id = parse(e.payload)?.grantEventId;
      if (typeof id !== "number" || !Number.isInteger(id)) return;
      db.query("UPDATE proj_grants SET revoked = 1 WHERE event_id = ? AND run_id = ?").run(id, e.run_id);
      return;
    }
    case "tool.approved": {
      if (e.actor !== "kernel") return;
      const id = parse(e.payload)?.grantEventId;
      if (typeof id !== "number" || !Number.isInteger(id)) return;
      db.query("UPDATE proj_grants SET used = 1 WHERE event_id = ? AND run_id = ? AND scope = 'once'").run(id, e.run_id);
      return;
    }
    case "policy.always_allow_changed": {
      if (e.actor !== "user" && e.actor !== "kernel") return;
      const p = parse(e.payload);
      if (!p || typeof p.enabled !== "boolean") return;
      db.query(
        "INSERT INTO proj_policy (run_id, always_allow, scope, event_id) VALUES (?, ?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET always_allow = excluded.always_allow, scope = excluded.scope, event_id = excluded.event_id",
      ).run(e.run_id, p.enabled ? 1 : 0, typeof p.scope === "string" ? p.scope : null, e.id);
      return;
    }
    case "constraint.pinned": {
      if (e.actor !== "kernel") return;
      const c = parse(e.payload)?.constraint as { id?: unknown } | undefined;
      if (!c || typeof c.id !== "string") return;
      db.query(
        "INSERT INTO proj_constraints (run_id, constraint_id, spec_json, event_id, first_seq) VALUES (?, ?, ?, ?, ?) ON CONFLICT(run_id, constraint_id) DO UPDATE SET spec_json = excluded.spec_json, event_id = excluded.event_id",
      ).run(e.run_id, c.id, JSON.stringify(c), e.id, e.seq);
      return;
    }
    case "tool.result": {
      const p = parse(e.payload);
      if (!p || p.ok !== true || typeof p.targetHash !== "string") return;
      // Events written before effectClass was logged fall back to the tool name.
      const effectClass = typeof p.effectClass === "string" ? p.effectClass : p.tool === "read_file" ? "read" : "file_write";
      if (effectClass === "read") return;
      db.query("INSERT INTO proj_touched (run_id, target_hash, event_id, seq) VALUES (?, ?, ?, ?)").run(
        e.run_id,
        p.targetHash,
        e.id,
        e.seq,
      );
      return;
    }
    case "rollback.completed": {
      if (e.actor !== "kernel") return;
      const p = parse(e.payload);
      if (!p || typeof p.rolledBackAfterSeq !== "number") return;
      db.query("INSERT INTO proj_rollbacks (run_id, after_seq, up_to_seq, preserved_seq) VALUES (?, ?, ?, ?)").run(
        e.run_id,
        p.rolledBackAfterSeq,
        e.seq,
        typeof p.preRestoreEventSeq === "number" ? p.preRestoreEventSeq : null,
      );
      return;
    }
    case "budget.reset": {
      ensureBudgetRow(db, e.run_id);
      const p = parse(e.payload);
      if (p?.resetCost !== false) {
        db.query("UPDATE proj_budget_window SET last_reset_seq = ? WHERE run_id = ?").run(e.seq, e.run_id);
      }
      if (p?.clearWatch !== false) {
        db.query("UPDATE proj_budget_window SET watch_seq = -1, turns_since_watch = 0 WHERE run_id = ?").run(e.run_id);
      }
      if (!p) return;
      const sets: string[] = [];
      const vals: unknown[] = [];
      const set = (col: string, v: unknown): void => {
        sets.push(`${col} = ?`);
        vals.push(v);
      };
      if (typeof p.baseSteps === "number") set("base_steps", p.baseSteps);
      if (typeof p.baseTokens === "number") set("base_tokens", p.baseTokens);
      if (typeof p.baseCostUsd === "number") set("base_cost", p.baseCostUsd);
      if (p.windowMaxSteps !== undefined) {
        set("win_steps_set", 1);
        set("win_max_steps", p.windowMaxSteps);
      }
      if (p.windowMaxTokens !== undefined) {
        set("win_tokens_set", 1);
        set("win_max_tokens", p.windowMaxTokens);
      }
      if (p.windowMaxCostUsd !== undefined) {
        set("win_cost_set", 1);
        set("win_max_cost", p.windowMaxCostUsd);
      }
      if (typeof p.notifyOnly === "boolean") set("notify_only", p.notifyOnly ? 1 : 0);
      if (sets.length > 0) db.query(`UPDATE proj_budget_window SET ${sets.join(", ")} WHERE run_id = ?`).run(...vals, e.run_id);
      return;
    }
    case "transcript.append":
    case "transcript.seeded": {
      if (e.actor !== "kernel") return;
      const items = parse(e.payload)?.items;
      if (!Array.isArray(items)) return;
      insertTranscriptItems(db, e.run_id, e.seq, items);
      return;
    }
    case "transcript.rewrite": {
      if (e.actor !== "kernel") return;
      const sup = parse(e.payload)?.supersedes;
      if (!Array.isArray(sup)) return;
      const upd = db.query(
        "UPDATE proj_transcript SET superseded_by = ? WHERE run_id = ? AND seq = ? AND idx = ? AND superseded_by IS NULL",
      );
      for (const raw of sup) {
        const r = raw as Record<string, unknown>;
        if (typeof r.seq === "number" && typeof r.idx === "number") upd.run(e.seq, e.run_id, r.seq, r.idx);
      }
      const items = parse(e.payload)?.items;
      if (Array.isArray(items)) insertTranscriptItems(db, e.run_id, e.seq, items);
      return;
    }
    case "budget.watch": {
      ensureBudgetRow(db, e.run_id);
      db.query(
        "UPDATE proj_budget_window SET watch_seq = ?, turns_since_watch = 0 WHERE run_id = ? AND watch_seq < 0 AND ? > last_reset_seq",
      ).run(e.seq, e.run_id, e.seq);
      return;
    }
    case "model.turn": {
      if (e.actor !== "model") return;
      db.query(
        "UPDATE proj_budget_window SET turns_since_watch = turns_since_watch + 1 WHERE run_id = ? AND watch_seq >= 0 AND ? > watch_seq",
      ).run(e.run_id, e.seq);
      return;
    }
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
        "UPDATE proj_sessions SET turn_count = max(turn_count, ?), last_activity = ? WHERE run_id = ?",
      ).run(turn, e.id, e.run_id);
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

/** Callers own the transaction. */
export function replayRunProjections(db: Database, runId: string): void {
  for (const t of PROJECTION_TABLES) db.query(`DELETE FROM ${t} WHERE run_id = ?`).run(runId);
  const events = db
    .query("SELECT id, run_id, seq, actor, kind, payload FROM events WHERE run_id = ? ORDER BY seq ASC")
    .all(runId) as ProjectionEvent[];
  for (const e of events) applyProjections(db, e);
}

export function rebuildRunProjections(db: Database, runId: string): void {
  db.transaction(() => replayRunProjections(db, runId))();
}

export function backfillAllProjections(db: Database): void {
  const runs = db.query("SELECT id FROM runs ORDER BY id").all() as { id: string }[];
  for (const r of runs) replayRunProjections(db, r.id);
}

function snapshotRun(db: Database, runId: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const t of PROJECTION_TABLES) {
    out[t] = JSON.stringify(db.query(`SELECT * FROM ${t} WHERE run_id = ? ORDER BY rowid`).all(runId));
  }
  return out;
}

/** Diffs the stored projections against a replay from events; the replay is rolled back. */
export function verifyProjections(db: Database, runId: string): { ok: boolean; diffs: string[] } {
  let stored: Record<string, string>;
  let replayed: Record<string, string>;
  db.exec("SAVEPOINT proj_verify");
  try {
    stored = snapshotRun(db, runId);
    replayRunProjections(db, runId);
    replayed = snapshotRun(db, runId);
  } finally {
    db.exec("ROLLBACK TO proj_verify");
    db.exec("RELEASE proj_verify");
  }
  const diffs = PROJECTION_TABLES.filter((t) => stored[t] !== replayed[t]).map(
    (t) => `${t}: stored ${stored[t]} != replayed ${replayed[t]}`,
  );
  return { ok: diffs.length === 0, diffs };
}

export function projectedAlwaysAllow(db: Database, runId: string): boolean {
  const row = db.query("SELECT always_allow FROM proj_policy WHERE run_id = ?").get(runId) as { always_allow: number } | null;
  return row?.always_allow === 1;
}

export function projectedConstraints<T>(db: Database, runId: string): T[] {
  const rows = db
    .query("SELECT spec_json FROM proj_constraints WHERE run_id = ? ORDER BY first_seq")
    .all(runId) as { spec_json: string }[];
  return rows.map((r) => JSON.parse(r.spec_json) as T);
}

export function projectedTouchedTargetHashes(db: Database, runId: string): Set<string> {
  const rows = db
    .query(
      "SELECT t.target_hash FROM proj_touched t WHERE t.run_id = ? AND NOT EXISTS (SELECT 1 FROM proj_rollbacks r WHERE r.run_id = t.run_id AND t.seq > r.after_seq AND t.seq < r.up_to_seq AND (r.preserved_seq IS NULL OR r.preserved_seq != t.seq)) ORDER BY t.seq",
    )
    .all(runId) as { target_hash: string }[];
  return new Set(rows.map((r) => r.target_hash));
}

export function projectedBudgetWindow(db: Database, runId: string): BudgetWindowRow {
  const row = db.query("SELECT * FROM proj_budget_window WHERE run_id = ?").get(runId) as BudgetWindowRow | null;
  return row ?? BUDGET_DEFAULTS;
}

export interface TranscriptRow {
  seq: number;
  idx: number;
  role: string;
  item_kind: string;
  source: string;
  tool_call_id: string | null;
  blob_ref: string;
  superseded_by: number | null;
}

/** The run's transcript items in canonical order; superseded rows are kept, marked. */
export function projectedTranscript(db: Database, runId: string): TranscriptRow[] {
  return db
    .query(
      "SELECT seq, idx, role, item_kind, source, tool_call_id, blob_ref, superseded_by FROM proj_transcript WHERE run_id = ? ORDER BY seq, idx",
    )
    .all(runId) as TranscriptRow[];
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
  turn_count: number;
}

function sessionRow(db: Database, sessionId: string): SessionRow | null {
  return db.query(
    "SELECT run_id AS session_id, project_root, title, mode, model, effort, archived, deleted, created, last_activity, turn_count FROM proj_sessions WHERE run_id = ?",
  ).get(sessionId) as SessionRow | null;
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
}

/** Live sessions, newest activity first. Cost is computed on read, not stored. */
export function listProjectedSessions(db: Database, filter: SessionListFilter): { rows: SessionRow[]; next: string | null } {
  const limit = Math.min(Math.max(filter.limit ?? 100, 1), 1000);
  let before = Number.MAX_SAFE_INTEGER;
  if (filter.before !== undefined) {
    if (!/^[0-9]+$/.test(filter.before)) throw new Error(`invalid before cursor: ${filter.before}`);
    before = Number(filter.before);
  }
  const archived = filter.archived;
  const rows = db
    .query(
      `SELECT run_id AS session_id, project_root, title, mode, model, effort, archived, deleted, created, last_activity, turn_count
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
