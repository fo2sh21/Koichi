import { readDbBlob } from "./db-blobs.ts";
import type { ProjectionEvent } from "./projections.ts";
import { scrubStringWithFlag, stripTerminalEscapes } from "./scrub.ts";
import type { SqlDb as Database } from "./sqlite.ts";

export const SEARCH_SNIPPET_MAX = 4096;

const SEARCH_EVENT_FILTER =
  "kind = 'transcript.append' OR kind = 'transcript.seeded' OR kind = 'transcript.rewrite' OR kind = 'session.handover' OR kind = 'session.rewound'";

const SEARCH_FTS_SQL =
  "CREATE VIRTUAL TABLE IF NOT EXISTS fts_session_text USING fts5(text, session_id UNINDEXED, event_id UNINDEXED, content='proj_search', content_rowid='rowid')";

export function searchTokens(query: string): string[] {
  return query
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
}

export function buildSearchPhraseQuery(query: string): string {
  const tokens = searchTokens(query);
  if (tokens.length === 0) throw new Error("sessions.search query must not be empty");
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(" ");
}

export function cleanSearchSnippet(text: string): string {
  return stripTerminalEscapes(text).slice(0, SEARCH_SNIPPET_MAX);
}

export function searchFtsAvailable(db: Database): boolean {
  const row = db
    .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'fts_session_text'")
    .get() as { sql: string } | null | undefined;
  return !!row && row.sql.includes("content='proj_search'");
}

interface SearchItemRef {
  idx: number;
  itemKind: string;
  blobRef: string;
}

function parseItemRefs(payload: string): SearchItemRef[] {
  let items: unknown;
  try {
    items = (JSON.parse(payload) as { items?: unknown }).items;
  } catch {
    return [];
  }
  if (!Array.isArray(items)) return [];
  const out: SearchItemRef[] = [];
  for (const raw of items) {
    const m = raw as Record<string, unknown>;
    if (typeof m.idx !== "number" || typeof m.itemKind !== "string" || typeof m.blobRef !== "string") continue;
    out.push({ idx: m.idx, itemKind: m.itemKind, blobRef: m.blobRef });
  }
  return out;
}

function sessionIdForRun(db: Database, runId: string): string {
  const self = db.query("SELECT 1 AS one FROM proj_sessions WHERE run_id = ?").get(runId);
  if (self) return runId;
  const link = db.query("SELECT run_id AS sessionId FROM proj_session_runs WHERE turn_run_id = ?").get(runId) as {
    sessionId: string;
  } | null | undefined;
  if (link) return link.sessionId;
  return runId;
}

function textForItemKind(itemKind: string, blobText: string): string | null {
  let item: { kind?: unknown; text?: unknown; content?: unknown };
  try {
    item = JSON.parse(blobText) as { kind?: unknown; text?: unknown; content?: unknown };
  } catch {
    return null;
  }
  if (itemKind === "user_text" && item.kind === "user_text" && typeof item.text === "string") return item.text;
  if (itemKind === "assistant" && item.kind === "assistant" && typeof item.text === "string") return item.text;
  if (itemKind === "tool_result" && item.kind === "tool_result" && typeof item.content === "string") return item.content;
  return null;
}

function indexItems(
  db: Database,
  runId: string,
  sessionId: string,
  eventId: number,
  seq: number,
  refs: readonly SearchItemRef[],
): void {
  const ins = db.query(
    "INSERT OR IGNORE INTO proj_search (session_id, event_id, run_id, seq, idx, text) VALUES (?, ?, ?, ?, ?, ?)",
  );
  for (const ref of refs) {
    let raw: string;
    try {
      raw = readDbBlob(db, ref.blobRef).toString("utf8");
    } catch {
      continue;
    }
    const text = textForItemKind(ref.itemKind, raw);
    if (text === null) continue;
    const scrubbed = stripTerminalEscapes(scrubStringWithFlag(text).out).trim();
    if (scrubbed.length === 0) continue;
    ins.run(sessionId, eventId, runId, seq, ref.idx, scrubbed);
  }
}

function parseRewindCut(payload: string): { runId: string; cutSeq: number } | null {
  let p: unknown;
  try {
    p = JSON.parse(payload);
  } catch {
    return null;
  }
  const m = p as Record<string, unknown>;
  if (typeof m.runId !== "string" || m.runId.length === 0) return null;
  if (typeof m.cutSeq !== "number" || !Number.isInteger(m.cutSeq)) return null;
  return { runId: m.runId, cutSeq: m.cutSeq };
}

function turnOfEventRun(
  db: Database,
  runId: string,
): { sessionId: string; turn: number } {
  const starts = db
    .query("SELECT run_id AS sessionId, payload FROM events WHERE kind = 'session.turn_started'")
    .all() as { sessionId: string; payload: string }[];
  for (const s of starts) {
    let p: unknown;
    try {
      p = JSON.parse(s.payload);
    } catch {
      continue;
    }
    const m = p as Record<string, unknown>;
    if (m.runId === runId && typeof m.turn === "number") return { sessionId: s.sessionId, turn: m.turn };
  }
  return { sessionId: runId, turn: 0 };
}

function isCutByRewind(db: Database, runId: string, seq: number, eventId: number): boolean {
  const self = turnOfEventRun(db, runId);
  const rewinds = db
    .query("SELECT id, run_id AS sessionId, payload FROM events WHERE kind = 'session.rewound' AND actor = 'kernel' AND id > ?")
    .all(eventId) as { id: number; sessionId: string; payload: string }[];
  for (const r of rewinds) {
    if (r.sessionId !== self.sessionId) continue;
    const cut = parseRewindCut(r.payload);
    if (!cut) continue;
    let ckptTurn = 0;
    if (cut.runId !== r.sessionId) {
      const found = turnOfEventRun(db, cut.runId);
      if (found.sessionId === r.sessionId) ckptTurn = found.turn;
    }
    if (runId === cut.runId && seq >= cut.cutSeq) return true;
    if (self.turn > ckptTurn && runId !== r.sessionId) return true;
  }
  return false;
}

function applyRewindCut(db: Database, e: ProjectionEvent): void {
  const cut = parseRewindCut(e.payload);
  if (!cut) return;
  const sessionId = e.run_id;
  const link = db
    .query("SELECT turn FROM proj_session_runs WHERE run_id = ? AND turn_run_id = ?")
    .get(sessionId, cut.runId) as { turn: number } | null | undefined;
  const ckptTurn = link?.turn ?? 0;
  db.query("DELETE FROM proj_search WHERE run_id = ? AND seq >= ? AND event_id < ?").run(cut.runId, cut.cutSeq, e.id);
  const runs = db
    .query("SELECT turn_run_id AS runId FROM proj_session_runs WHERE run_id = ? AND turn > ?")
    .all(sessionId, ckptTurn) as { runId: string }[];
  for (const r of runs) {
    db.query("DELETE FROM proj_search WHERE run_id = ? AND event_id < ?").run(r.runId, e.id);
  }
}

export function applySearchProjection(db: Database, e: ProjectionEvent): void {
  if (e.kind === "session.rewound") {
    if (e.actor !== "kernel") return;
    applyRewindCut(db, e);
    return;
  }
  if (e.kind === "transcript.append" || e.kind === "transcript.seeded") {
    if (e.actor !== "kernel") return;
    if (isCutByRewind(db, e.run_id, e.seq, e.id)) return;
    const refs = parseItemRefs(e.payload);
    if (refs.length === 0) return;
    indexItems(db, e.run_id, sessionIdForRun(db, e.run_id), e.id, e.seq, refs);
    return;
  }
  if (e.kind === "transcript.rewrite") {
    if (e.actor !== "kernel") return;
    if (isCutByRewind(db, e.run_id, e.seq, e.id)) return;
    const refs = parseItemRefs(e.payload);
    if (refs.length === 0) return;
    indexItems(db, e.run_id, sessionIdForRun(db, e.run_id), e.id, e.seq, refs);
    return;
  }
  if (e.kind === "transcript.rewrite") {
    if (e.actor !== "kernel") return;
    let sup: unknown;
    try {
      sup = (JSON.parse(e.payload) as { supersedes?: unknown }).supersedes;
    } catch {
      return;
    }
    if (Array.isArray(sup)) {
      const del = db.query("DELETE FROM proj_search WHERE run_id = ? AND seq = ? AND idx = ?");
      for (const raw of sup) {
        const r = raw as Record<string, unknown>;
        if (typeof r.seq !== "number" || typeof r.idx !== "number") continue;
        del.run(e.run_id, r.seq, r.idx);
      }
    }
    const refs = parseItemRefs(e.payload);
    if (refs.length === 0) return;
    indexItems(db, e.run_id, sessionIdForRun(db, e.run_id), e.id, e.seq, refs);
    return;
  }
  if (e.kind === "session.handover") {
    if (e.actor !== "kernel" && e.actor !== "user") return;
    db.query("DELETE FROM proj_search WHERE run_id = ? AND seq < ?").run(e.run_id, e.seq);
  }
}

export function rebuildSearchIndex(db: Database): void {
  db.exec("DELETE FROM proj_search");
  const rows = db
    .query(`SELECT id, run_id AS runId, seq, actor, kind, payload FROM events WHERE ${SEARCH_EVENT_FILTER} ORDER BY id`)
    .all() as { id: number; runId: string; seq: number; actor: string; kind: string; payload: string }[];
  for (const r of rows) {
    applySearchProjection(db, { id: r.id, run_id: r.runId, seq: r.seq, actor: r.actor, kind: r.kind, payload: r.payload });
  }
}

export function ensureSearchShapes(db: Database): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS proj_search (session_id TEXT NOT NULL, event_id INTEGER NOT NULL, run_id TEXT NOT NULL, seq INTEGER NOT NULL, idx INTEGER NOT NULL, text TEXT NOT NULL, PRIMARY KEY (run_id, seq, idx))",
  );
  const stale = db
    .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'fts_session_text'")
    .get() as { sql: string } | null | undefined;
  if (stale && !stale.sql.includes("content='proj_search'")) db.exec("DROP TABLE fts_session_text");
  let fts = false;
  try {
    db.exec(SEARCH_FTS_SQL);
    fts = true;
  } catch {
    fts = false;
  }
  if (fts) {
    db.exec(
      "CREATE TRIGGER IF NOT EXISTS trg_search_ai AFTER INSERT ON proj_search BEGIN INSERT INTO fts_session_text(rowid, text, session_id, event_id) VALUES (new.rowid, new.text, new.session_id, new.event_id); END",
    );
    db.exec(
      "CREATE TRIGGER IF NOT EXISTS trg_search_ad AFTER DELETE ON proj_search BEGIN INSERT INTO fts_session_text(fts_session_text, rowid, text, session_id, event_id) VALUES ('delete', old.rowid, old.text, old.session_id, old.event_id); END",
    );
    db.exec(
      "CREATE TRIGGER IF NOT EXISTS trg_search_au AFTER UPDATE ON proj_search BEGIN INSERT INTO fts_session_text(fts_session_text, rowid, text, session_id, event_id) VALUES ('delete', old.rowid, old.text, old.session_id, old.event_id); INSERT INTO fts_session_text(rowid, text, session_id, event_id) VALUES (new.rowid, new.text, new.session_id, new.event_id); END",
    );
  }
  const count = db.query("SELECT COUNT(*) AS n FROM proj_search").get() as { n: number };
  if (count.n > 0) return;
  const pending = db.query(`SELECT COUNT(*) AS n FROM events WHERE ${SEARCH_EVENT_FILTER}`).get() as { n: number };
  if (pending.n === 0) return;
  rebuildSearchIndex(db);
}
