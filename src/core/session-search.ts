import { readDbBlob } from "./db-blobs.ts";
import { scrubSecrets } from "./event-log.ts";
import { listProjectedSessions, sessionTurnRuns } from "./session-projections.ts";
import { projectedTranscript } from "./projections.ts";
import type { SqlDb as Database } from "./sqlite.ts";
import { decodeTranscriptItem, type TranscriptItem } from "./transcript.ts";

export interface SessionSearchHit {
  sessionId: string;
  cursor: number;
  snippet: string;
}

const SNIPPET_MAX = 4096;

function scrubbed(text: string): string {
  return String(scrubSecrets(text) ?? "");
}

function itemText(item: TranscriptItem): string {
  switch (item.kind) {
    case "user_text":
    case "prior_context":
    case "summary":
    case "note":
      return item.text;
    case "assistant": {
      const parts = [item.text];
      for (const r of item.reasoning) parts.push(r.text);
      for (const c of item.toolCalls) parts.push(c.name);
      return parts.join("\n");
    }
    case "tool_result":
      return item.content;
    case "attachment":
      return item.name;
  }
}

interface IndexRow {
  sessionId: string;
  eventId: number;
  blobRef: string;
  text: string;
}

function collectRows(db: Database): IndexRow[] {
  const seen = new Set<string>();
  const rows: IndexRow[] = [];
  let before: string | undefined;
  for (;;) {
    const page = listProjectedSessions(db, { limit: 1000, ...(before !== undefined ? { before } : {}) });
    for (const s of page.rows) {
      const runIds = [s.session_id, ...sessionTurnRuns(db, s.session_id).map((t) => t.runId)];
      for (const runId of runIds) {
        for (const t of projectedTranscript(db, runId)) {
          if (t.superseded_by !== null || seen.has(t.blob_ref)) continue;
          seen.add(t.blob_ref);
          let item: TranscriptItem;
          try {
            item = decodeTranscriptItem(readDbBlob(db, t.blob_ref).toString("utf8"));
          } catch {
            continue;
          }
          const text = scrubbed(itemText(item));
          if (text.trim().length === 0) continue;
          const ev = db.query("SELECT id FROM events WHERE run_id = ? AND seq = ?").get(runId, t.seq) as {
            id: number;
          } | null;
          if (!ev) continue;
          rows.push({ sessionId: s.session_id, eventId: ev.id, blobRef: t.blob_ref, text });
        }
      }
    }
    if (page.next === null) break;
    before = page.next;
  }
  return rows;
}

function ensureFts(db: Database): boolean {
  try {
    db.exec(
      "CREATE VIRTUAL TABLE IF NOT EXISTS fts_session_text USING fts5(session_id UNINDEXED, event_id UNINDEXED, blob_ref UNINDEXED, text)",
    );
    return true;
  } catch {
    return false;
  }
}

export function validateSearchQuery(query: string): string {
  const q = query.trim();
  if (q.length === 0) throw new Error("query must not be empty");
  if ((q.match(/"/g) ?? []).length % 2 !== 0) throw new Error("query has unbalanced quotes");
  return q;
}

function ftsSnippet(db: Database, q: string, limit: number): SessionSearchHit[] {
  const found = db
    .query(
      "SELECT session_id AS sessionId, event_id AS eventId, snippet(fts_session_text, 3, '', '', '…', 64) AS snippet FROM fts_session_text WHERE fts_session_text MATCH ? LIMIT ?",
    )
    .all(q, limit) as { sessionId: string; eventId: number; snippet: string }[];
  return found.map((f) => ({ sessionId: f.sessionId, cursor: f.eventId, snippet: scrubbed(f.snippet).slice(0, SNIPPET_MAX) }));
}

function likeSnippet(db: Database, q: string, limit: number): SessionSearchHit[] {
  const needle = q.toLowerCase();
  const out: SessionSearchHit[] = [];
  for (const r of collectRows(db)) {
    if (out.length >= limit) break;
    const at = r.text.toLowerCase().indexOf(needle);
    if (at < 0) continue;
    const start = Math.max(0, at - 120);
    const end = Math.min(r.text.length, at + needle.length + 120);
    const snippet = `${start > 0 ? "…" : ""}${r.text.slice(start, end)}${end < r.text.length ? "…" : ""}`;
    out.push({ sessionId: r.sessionId, cursor: r.eventId, snippet: snippet.slice(0, SNIPPET_MAX) });
  }
  return out;
}

export function searchSessions(db: Database, query: string, limit = 50): SessionSearchHit[] {
  const q = validateSearchQuery(query);
  const n = Math.min(Math.max(limit, 1), 1000);
  if (!ensureFts(db)) return likeSnippet(db, q, n);
  db.exec("DELETE FROM fts_session_text");
  const ins = db.query("INSERT INTO fts_session_text (session_id, event_id, blob_ref, text) VALUES (?, ?, ?, ?)");
  for (const r of collectRows(db)) ins.run(r.sessionId, r.eventId, r.blobRef, r.text);
  try {
    return ftsSnippet(db, q, n);
  } catch {
    throw new Error(`query is not valid full-text syntax: ${q}`);
  }
}
