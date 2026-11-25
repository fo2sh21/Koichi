import {
  buildSearchPhraseQuery,
  cleanSearchSnippet,
  searchFtsAvailable,
  searchTokens,
} from "./session-search-index.ts";
import type { SqlDb as Database } from "./sqlite.ts";

export interface SessionSearchHit {
  sessionId: string;
  cursor: number;
  snippet: string;
}

export function validateSearchQuery(query: string): string {
  const q = query.trim();
  if (q.length === 0) throw new Error("sessions.search query must not be empty");
  return q;
}

export function searchSessions(db: Database, query: string, limit = 50): SessionSearchHit[] {
  const q = validateSearchQuery(query);
  const n = Math.min(Math.max(Math.floor(limit), 1), 1000);
  if (searchFtsAvailable(db)) return ftsSearch(db, q, n);
  return likeSearch(db, q, n);
}

interface FtsRow {
  sessionId: string;
  eventId: number;
  snippet: string;
}

function ftsSearch(db: Database, query: string, limit: number): SessionSearchHit[] {
  const phrase = buildSearchPhraseQuery(query);
  const rows = db
    .query(
      "SELECT f.session_id AS sessionId, f.event_id AS eventId, snippet(fts_session_text, 0, '', '', '…', 64) AS snippet FROM fts_session_text AS f JOIN proj_sessions AS s ON s.run_id = f.session_id WHERE fts_session_text MATCH ? AND s.deleted = 0 LIMIT ?",
    )
    .all(phrase, limit) as FtsRow[];
  return rows.map((r) => ({ sessionId: r.sessionId, cursor: r.eventId, snippet: cleanSearchSnippet(r.snippet) }));
}

interface LikeRow {
  sessionId: string;
  eventId: number;
  text: string;
}

function windowAround(text: string, at: number): string {
  const start = Math.max(0, at - 120);
  const end = Math.min(text.length, at + 120);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

function likeSearch(db: Database, query: string, limit: number): SessionSearchHit[] {
  const tokens = searchTokens(query).map((t) => t.toLowerCase());
  const rows = db
    .query(
      "SELECT p.session_id AS sessionId, p.event_id AS eventId, p.text AS text FROM proj_search AS p JOIN proj_sessions AS s ON s.run_id = p.session_id WHERE s.deleted = 0",
    )
    .all() as LikeRow[];
  const hits: SessionSearchHit[] = [];
  for (const row of rows) {
    const lower = row.text.toLowerCase();
    let first = -1;
    let ok = true;
    for (const t of tokens) {
      const at = lower.indexOf(t);
      if (at === -1) {
        ok = false;
        break;
      }
      if (first === -1 || at < first) first = at;
    }
    if (!ok) continue;
    hits.push({ sessionId: row.sessionId, cursor: row.eventId, snippet: cleanSearchSnippet(windowAround(row.text, first)) });
    if (hits.length >= limit) break;
  }
  return hits;
}
