import { builtinModules } from "node:module";
import { fileStem } from "./extract.ts";
import { cachedFileGraph, indexStamp } from "./graph-cache.ts";
import type { IndexService } from "./service.ts";

/** File links by position in `paths`. The index stores the last part of each import, so a link to one of several files with that name is kept apart as unsure. */
export interface Links {
  paths: string[];
  at: Map<string, number>;
  uses: number[][];
  usedBy: number[][];
  unsureUses: number[][];
  unsureUsedBy: number[][];
}

const BUILTIN = new Set(builtinModules.map((m) => fileStem(m)));
const cache = new WeakMap<IndexService, { stamp: string; links: Links }>();

export function fileLinks(svc: IndexService): Links {
  const stamp = indexStamp(svc);
  const hit = cache.get(svc);
  if (hit?.stamp === stamp) return hit.links;
  const links = build(svc);
  cache.set(svc, { stamp, links });
  return links;
}

function build(svc: IndexService): Links {
  const graph = cachedFileGraph(svc);
  const files = svc.db.query("SELECT id, path FROM files ORDER BY id").all() as { id: number; path: string }[];
  const paths = files.map((f) => f.path);
  const posOf = new Map(files.map((f, i) => [f.id, i]));
  const byStem = new Map<string, number[]>();
  paths.forEach((p, i) => {
    const s = fileStem(p);
    const list = byStem.get(s);
    if (list) list.push(i);
    else byStem.set(s, [i]);
  });
  const lists = (): number[][] => paths.map(() => []);
  const out: Links = { paths, at: new Map(paths.map((p, i) => [p, i])), uses: lists(), usedBy: lists(), unsureUses: lists(), unsureUsedBy: lists() };
  for (const r of svc.db.query("SELECT file_id, stem FROM file_imports ORDER BY file_id, stem").all() as { file_id: number; stem: string }[]) {
    const src = posOf.get(r.file_id);
    const named = byStem.get(r.stem)?.filter((d) => d !== src);
    if (src === undefined || !named || named.length === 0) continue;
    const called = named.filter((d) => hasEdge(graph, src, d));
    const sure = called.length === 1 ? called : called.length === 0 && named.length === 1 && !BUILTIN.has(r.stem) ? named : [];
    for (const d of sure) {
      out.uses[src]!.push(d);
      out.usedBy[d]!.push(src);
    }
    if (sure.length > 0 || BUILTIN.has(r.stem)) continue;
    for (const d of called.length > 0 ? called : named) {
      out.unsureUses[src]!.push(d);
      out.unsureUsedBy[d]!.push(src);
    }
  }
  return out;
}

function hasEdge(g: { offsets: Int32Array; targets: Int32Array }, src: number, dst: number): boolean {
  let lo = g.offsets[src]!;
  let hi = g.offsets[src + 1]!;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (g.targets[mid]! < dst) lo = mid + 1;
    else hi = mid;
  }
  return lo < g.offsets[src + 1]! && g.targets[lo] === dst;
}

/** Groups of files that import each other in a circle, largest first. */
export function importCircles(links: Links): number[][] {
  const n = links.paths.length;
  const index = new Int32Array(n).fill(-1);
  const low = new Int32Array(n);
  const onStack = new Uint8Array(n);
  const stack: number[] = [];
  const found: number[][] = [];
  let next = 0;
  for (let root = 0; root < n; root++) {
    if (index[root] !== -1) continue;
    const work: { v: number; i: number }[] = [{ v: root, i: 0 }];
    while (work.length > 0) {
      const top = work[work.length - 1]!;
      const v = top.v;
      if (top.i === 0) {
        index[v] = low[v] = next++;
        stack.push(v);
        onStack[v] = 1;
      }
      const w = links.uses[v]![top.i++];
      if (w !== undefined) {
        if (index[w] === -1) work.push({ v: w, i: 0 });
        else if (onStack[w]) low[v] = Math.min(low[v]!, index[w]!);
        continue;
      }
      work.pop();
      const parent = work[work.length - 1];
      if (parent) low[parent.v] = Math.min(low[parent.v]!, low[v]!);
      if (low[v] !== index[v]) continue;
      const group: number[] = [];
      let x: number;
      do {
        x = stack.pop()!;
        onStack[x] = 0;
        group.push(x);
      } while (x !== v);
      if (group.length > 1) found.push(group.sort((a, b) => a - b));
    }
  }
  return found.sort((a, b) => b.length - a.length || a[0]! - b[0]!);
}

/** The shortest circle through the first file of a group. */
export function shortestCircle(links: Links, group: readonly number[]): number[] {
  const start = group[0]!;
  const inside = new Set(group);
  const from = new Map<number, number>();
  const queue = [start];
  for (let q = 0; q < queue.length; q++) {
    const v = queue[q]!;
    for (const w of links.uses[v]!) {
      if (w === start) {
        const path = [v];
        while (path[0] !== start) path.unshift(from.get(path[0]!)!);
        return path;
      }
      if (!inside.has(w) || from.has(w)) continue;
      from.set(w, v);
      queue.push(w);
    }
  }
  return [start];
}
