import { statSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../core/state-dir.ts";
import type { SqlDb } from "../core/sqlite.ts";
import { eligibilityChecker } from "./eligible.ts";
import { extract } from "./extract.ts";
import { nextGeneration } from "./indexer.ts";
import { canonical, indexReader, type ListOpts } from "./listing.ts";
import { applyExtraction, fileRows, inTransaction, removeFile } from "./store.ts";

export interface RefreshStats {
  indexed: number;
  flagged: number;
  removed: number;
  unchanged: number;
}

export async function reindexPaths(db: SqlDb, rootIn: string, rels: readonly string[], opts: ListOpts): Promise<RefreshStats> {
  const root = canonical(rootIn);
  const eligible = eligibilityChecker(root, opts);
  const read = indexReader(root, opts);
  const known = fileRows(db);
  const stats: RefreshStats = { indexed: 0, flagged: 0, removed: 0, unchanged: 0 };
  const work: { rel: string; lang: string | null; text?: string; size?: number; mtimeMs?: number }[] = [];
  for (const rel of new Set(rels)) {
    const lang = eligible(rel);
    const r = lang ? read(rel) : null;
    if (lang && r?.ok) work.push({ rel, lang, text: r.text, size: r.size, mtimeMs: r.mtimeMs });
    else work.push({ rel, lang: null });
  }
  const parsed = await Promise.all(work.map((w) => (w.lang && w.text !== undefined ? extract(w.lang, w.text) : null)));
  inTransaction(db, () => {
    const gen = nextGeneration(db);
    work.forEach((w, i) => {
      const prior = known.get(w.rel);
      const x = parsed[i];
      if (!w.lang || !x || w.text === undefined) {
        if (prior) {
          removeFile(db, prior.id);
          stats.removed++;
        }
        return;
      }
      const hash = sha256Hex(w.text);
      if (prior && prior.hash === hash && prior.stale === 0) {
        db.query("UPDATE files SET size = ?, mtime_ms = ? WHERE id = ?").run(w.size!, w.mtimeMs!, prior.id);
        stats.unchanged++;
        return;
      }
      stats[applyExtraction(db, prior, { rel: w.rel, lang: w.lang, size: w.size!, mtimeMs: w.mtimeMs!, hash }, x, gen)]++;
    });
  });
  return stats;
}

export function changedSince(db: SqlDb, rootIn: string, rels: readonly string[]): string[] {
  const root = canonical(rootIn);
  const known = fileRows(db);
  return rels.filter((rel) => {
    const row = known.get(rel);
    try {
      const st = statSync(join(root, rel));
      return !row || row.size !== st.size || row.mtime_ms !== st.mtimeMs;
    } catch {
      return row !== undefined;
    }
  });
}
