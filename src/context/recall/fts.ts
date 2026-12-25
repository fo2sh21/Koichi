import { scrubStringWithFlag, stripTerminalEscapes } from "../../core/scrub.ts";
import { openDatabase, type SqlDb } from "../../core/sqlite.ts";
import type { FoldEvent } from "../fold/index-build.ts";
import { withFullOutput } from "./full-output.ts";

export interface OutputHit {
  seq: number;
  tool: string;
  snippet: string;
}

interface Index {
  mem: SqlDb;
  indexed: Set<number>;
}

const indexes = new WeakMap<SqlDb, Index>();
const SNIPPET_AROUND = 90;
const MIN_TRIGRAM = 3;

export const cleanText = (s: string): string => {
  const scrubbed = scrubStringWithFlag(s).out;
  const stripped = stripTerminalEscapes(scrubbed);
  return stripped === scrubbed ? stripped : scrubStringWithFlag(stripped).out;
};

function strings(v: unknown, out: string[]): void {
  if (typeof v === "string") out.push(v);
  else if (typeof v === "number" || typeof v === "boolean") out.push(String(v));
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (typeof v === "object" && v !== null) for (const x of Object.values(v)) strings(x, out);
}

export function resultText(e: FoldEvent): { tool: string; text: string } | null {
  if (e.kind !== "tool.result") return null;
  let p: Record<string, unknown>;
  try {
    p = JSON.parse(e.payload) as Record<string, unknown>;
  } catch {
    return null;
  }
  const parts: string[] = [];
  strings(p["output"], parts);
  strings(p["error"], parts);
  strings(p["reason"], parts);
  const tool = typeof p["tool"] === "string" ? p["tool"] : "?";
  return { tool, text: cleanText(parts.join("\n")) };
}

function indexFor(db: SqlDb): Index {
  let ix = indexes.get(db);
  if (!ix) {
    const mem = openDatabase(":memory:");
    mem.exec("CREATE VIRTUAL TABLE out_fts USING fts5(tool UNINDEXED, text, tokenize='trigram')");
    ix = { mem, indexed: new Set() };
    indexes.set(db, ix);
  }
  return ix;
}

function snippet(text: string, tokens: readonly string[]): string {
  const hay = text.toLowerCase();
  let at = -1;
  for (const t of tokens) {
    at = hay.indexOf(t.toLowerCase());
    if (at >= 0) break;
  }
  const from = Math.max(0, at - SNIPPET_AROUND);
  const to = Math.min(text.length, Math.max(at, 0) + SNIPPET_AROUND * 2);
  return `${from > 0 ? "…" : ""}${text.slice(from, to).replace(/\s+/g, " ").trim()}${to < text.length ? "…" : ""}`;
}

// Events carry global ids, so one index per log serves every run; hits are limited to the given chain so a fork never reads its source run past the cut.
export function searchOutputs(db: SqlDb, events: readonly FoldEvent[], query: string, limit: number): OutputHit[] {
  const tokens = query.trim().split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length === 0) return [];
  const ix = indexFor(db);
  const ins = ix.mem.query("INSERT INTO out_fts (rowid, tool, text) VALUES (?, ?, ?)");
  const byId = new Map<number, FoldEvent>();
  for (const e of events) {
    if (e.kind !== "tool.result") continue;
    byId.set(e.id, e);
    if (ix.indexed.has(e.id)) continue;
    const r = resultText(withFullOutput(db, e));
    if (r !== null) ins.run(e.id, r.tool, r.text);
    ix.indexed.add(e.id);
  }
  const long = tokens.filter((t) => t.length >= MIN_TRIGRAM);
  const rows =
    long.length > 0
      ? (ix.mem
          .query("SELECT rowid AS id, tool, text FROM out_fts WHERE out_fts MATCH ? ORDER BY rowid")
          .all(long.map((t) => `"${t.replace(/"/g, '""')}"`).join(" ")) as { id: number; tool: string; text: string }[])
      : (ix.mem.query("SELECT rowid AS id, tool, text FROM out_fts ORDER BY rowid").all() as { id: number; tool: string; text: string }[]);
  const lower = tokens.map((t) => t.toLowerCase());
  const hits: OutputHit[] = [];
  for (const r of rows) {
    const e = byId.get(r.id);
    if (!e) continue;
    const text = cleanText(r.text);
    const hay = text.toLowerCase();
    if (!lower.every((t) => hay.includes(t))) continue;
    hits.push({ seq: e.seq, tool: cleanText(r.tool), snippet: snippet(text, tokens) });
  }
  hits.sort((a, b) => a.seq - b.seq);
  return hits.slice(-limit);
}
