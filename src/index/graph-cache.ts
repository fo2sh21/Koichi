import { buildFileGraph, type FileGraph, pageRank } from "./rank.ts";
import type { IndexService } from "./service.ts";

interface Cached {
  stamp: string;
  graph: FileGraph;
  rank?: Map<number, number>;
  buildMs: number;
  builtAt: number;
}

const SLOW_BUILD_MS = 300;
const STALE_FACTOR = 20;
const cache = new WeakMap<IndexService, Cached>();

/** total_changes covers writes on this connection, data_version those of any other process on the same index. */
export function indexStamp(svc: IndexService): string {
  const own = svc.db.query("SELECT total_changes() AS n").get() as { n: number };
  const other = svc.db.query("PRAGMA data_version").get() as { data_version: number };
  return `${own.n}:${other.data_version}`;
}

function build(svc: IndexService, stamp: string): Cached {
  const started = performance.now();
  const graph = buildFileGraph(svc.db);
  const entry: Cached = { stamp, graph, buildMs: performance.now() - started, builtAt: performance.now() };
  cache.set(svc, entry);
  return entry;
}

function entryFor(svc: IndexService, orderOnly: boolean): Cached {
  const stamp = indexStamp(svc);
  const hit = cache.get(svc);
  if (hit?.stamp === stamp) return hit;
  if (hit && orderOnly && hit.buildMs > SLOW_BUILD_MS && performance.now() - hit.builtAt < hit.buildMs * STALE_FACTOR) return hit;
  return build(svc, stamp);
}

export function cachedFileGraph(svc: IndexService): FileGraph {
  return entryFor(svc, false).graph;
}

/** Ranks only order results, so on a project where a rebuild is slow a recent one is reused after edits. */
export function cachedRank(svc: IndexService, focus: readonly number[] = []): Map<number, number> {
  const e = entryFor(svc, true);
  if (focus.length > 0) return pageRank(e.graph, focus);
  if (!e.rank) {
    const started = performance.now();
    e.rank = pageRank(e.graph);
    e.buildMs += performance.now() - started;
  }
  return e.rank;
}
