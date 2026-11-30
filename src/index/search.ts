import type { SqlDb } from "../core/sqlite.ts";
import { splitIdentifier } from "./store.ts";

export interface SymbolHit {
  handle: string;
  name: string;
  kind: string;
  path: string;
  line: number;
  endLine: number;
  score: number;
}

export interface SearchOpts {
  kind?: string;
  limit?: number;
  rank?: ReadonlyMap<number, number>;
}

function ftsQuery(query: string): string | null {
  const words = splitIdentifier(query).split(" ").filter((w) => w !== "");
  if (words.length === 0) return null;
  return words.map((w) => `"${w}"*`).join(" ");
}

export function searchSymbols(db: SqlDb, query: string, opts: SearchOpts = {}): SymbolHit[] {
  const q = ftsQuery(query);
  if (q === null) return [];
  const limit = opts.limit ?? 20;
  const rows = db
    .query(
      `SELECT n.handle, nm.text AS name, n.kind, f.path, f.id AS file_id, n.start_line AS line, n.end_line AS endLine, bm25(nodes_fts, 10.0, 4.0, 1.0) AS bm
       FROM nodes_fts JOIN nodes n ON n.id = nodes_fts.rowid JOIN names nm ON nm.id = n.name_id JOIN files f ON f.id = n.file_id
       WHERE nodes_fts MATCH ? ${opts.kind ? "AND n.kind = ?" : ""}
       ORDER BY bm LIMIT ?`,
    )
    .all(...(opts.kind ? [`{name split}: ${q}`, opts.kind, limit * 10] : [`{name split}: ${q}`, limit * 10])) as (Omit<SymbolHit, "score"> & { file_id: number; bm: number })[];
  const lower = query.toLowerCase();
  const maxRank = opts.rank ? Math.max(1e-12, ...opts.rank.values()) : 1;
  const scored = rows.map((r) => {
    const exact = r.name === query ? 3 : r.name.toLowerCase() === lower ? 2 : r.name.toLowerCase().startsWith(lower) ? 1 : 0;
    const pr = opts.rank ? (opts.rank.get(r.file_id) ?? 0) / maxRank : 0;
    return { handle: r.handle, name: r.name, kind: r.kind, path: r.path, line: r.line, endLine: r.endLine, score: exact * 10 - r.bm + pr * 5 };
  });
  scored.sort((a, b) => b.score - a.score || (a.handle < b.handle ? -1 : a.handle > b.handle ? 1 : 0));
  return scored.slice(0, limit);
}
