import { sha256Hex } from "../core/state-dir.ts";
import type { SqlDb } from "../core/sqlite.ts";
import { extract } from "./extract.ts";
import { indexReader, listIndexable } from "./listing.ts";
import { openIndex } from "./schema.ts";
import { fileRows, flagParseErrors, inTransaction, removeFile, writeFile, type FileFacts } from "./store.ts";

export interface IndexStats {
  listed: number;
  unchanged: number;
  indexed: number;
  removed: number;
  refused: number;
  flagged: number;
  ms: number;
}

export interface IndexOpts {
  stateDir: string;
  batch?: number;
  maxBytes?: number;
}

function nextGeneration(db: SqlDb): number {
  const row = db.query("SELECT value FROM index_meta WHERE key = 'generation'").get() as { value: string } | null;
  const gen = Number(row?.value ?? "0") + 1;
  db.query("INSERT OR REPLACE INTO index_meta(key, value) VALUES ('generation', ?)").run(String(gen));
  return gen;
}

export async function indexRepo(db: SqlDb, root: string, opts: IndexOpts): Promise<IndexStats> {
  const started = performance.now();
  const listing = listIndexable(root, { stateDir: opts.stateDir, maxBytes: opts.maxBytes });
  const known = fileRows(db);
  const stats: IndexStats = { listed: listing.files.length, unchanged: 0, indexed: 0, removed: 0, refused: 0, flagged: 0, ms: 0 };
  const gen = inTransaction(db, () => nextGeneration(db));
  const read1 = indexReader(root, { stateDir: opts.stateDir, maxBytes: opts.maxBytes });
  const seen = new Set<string>();
  type Pending = { facts: FileFacts; x: Awaited<ReturnType<typeof extract>> };
  let pending: Pending[] = [];
  const flush = (): void => {
    if (pending.length === 0) return;
    const batch = pending;
    pending = [];
    inTransaction(db, () => {
      for (const p of batch) {
        const prior = known.get(p.facts.rel);
        if (p.x.parseErrors > 0 && prior && (prior.parse_errors === 0 || prior.stale === 1)) {
          flagParseErrors(db, prior.id, p.x.parseErrors, p.facts);
          stats.flagged++;
        } else {
          writeFile(db, p.facts, p.x, gen);
          stats.indexed++;
        }
      }
    });
  };
  for (const f of listing.files) {
    seen.add(f.rel);
    const prior = known.get(f.rel);
    if (prior && prior.size === f.size && prior.mtime_ms === f.mtimeMs) {
      stats.unchanged++;
      continue;
    }
    const read = read1(f.rel);
    if (!read.ok) {
      stats.refused++;
      continue;
    }
    const hash = sha256Hex(read.text);
    const facts: FileFacts = { rel: f.rel, lang: f.lang, size: read.size, mtimeMs: read.mtimeMs, hash };
    if (prior && prior.hash === hash && prior.stale === 0) {
      inTransaction(db, () => db.query("UPDATE files SET size = ?, mtime_ms = ? WHERE id = ?").run(read.size, read.mtimeMs, prior.id));
      stats.unchanged++;
      continue;
    }
    pending.push({ facts, x: await extract(f.lang, read.text) });
    if (pending.length >= (opts.batch ?? 200)) flush();
  }
  flush();
  const gone = [...known.values()].filter((r) => !seen.has(r.path));
  if (gone.length > 0) inTransaction(db, () => gone.forEach((r) => removeFile(db, r.id)));
  stats.removed = gone.length;
  stats.ms = Math.round(performance.now() - started);
  return stats;
}

export async function buildIndex(root: string, opts: IndexOpts): Promise<{ db: SqlDb; path: string; stats: IndexStats }> {
  const { db, path } = openIndex(opts.stateDir, root);
  return { db, path, stats: await indexRepo(db, root, opts) };
}
