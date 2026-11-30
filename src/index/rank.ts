import type { SqlDb } from "../core/sqlite.ts";
import { fileStem } from "./extract.ts";

export interface FileGraph {
  ids: number[];
  offsets: Int32Array;
  targets: Int32Array;
  weights: Float64Array;
  outWeight: Float64Array;
}

const MAX_DEFINERS = 20;
const IMPORTED = 10;
const NOT_IMPORTED = 0.1;

export function buildFileGraph(db: SqlDb): FileGraph {
  const files = db.query("SELECT id, path FROM files ORDER BY id").all() as { id: number; path: string }[];
  const ids = files.map((r) => r.id);
  const pos = new Map(ids.map((id, i) => [id, i]));
  const stems = files.map((f) => fileStem(f.path));
  const imports = new Map<number, Set<string>>();
  for (const r of db.query("SELECT file_id, stem FROM file_imports").all() as { file_id: number; stem: string }[]) {
    const p = pos.get(r.file_id)!;
    const set = imports.get(p) ?? new Set<string>();
    set.add(r.stem);
    imports.set(p, set);
  }
  const definers = new Map<number, number[]>();
  for (const r of db.query("SELECT DISTINCT name_id, file_id FROM nodes WHERE local = 0").all() as { name_id: number; file_id: number }[]) {
    const list = definers.get(r.name_id) ?? [];
    list.push(pos.get(r.file_id)!);
    definers.set(r.name_id, list);
  }
  const edges = new Map<number, Map<number, number>>();
  for (const r of db.query("SELECT name_id, file_id, length(lines) / 4 AS cnt FROM refs").all() as { name_id: number; file_id: number; cnt: number }[]) {
    const defs = definers.get(r.name_id);
    if (!defs || defs.length > MAX_DEFINERS) continue;
    const src = pos.get(r.file_id)!;
    const w = Math.sqrt(r.cnt) / defs.length;
    for (const dst of defs) {
      if (dst === src) continue;
      const wi = w * (imports.get(src)?.has(stems[dst]!) ? IMPORTED : NOT_IMPORTED);
      const row = edges.get(src) ?? new Map<number, number>();
      row.set(dst, (row.get(dst) ?? 0) + wi);
      edges.set(src, row);
    }
  }
  const offsets = new Int32Array(ids.length + 1);
  const outWeight = new Float64Array(ids.length);
  let total = 0;
  for (let i = 0; i < ids.length; i++) {
    offsets[i] = total;
    total += edges.get(i)?.size ?? 0;
  }
  offsets[ids.length] = total;
  const targets = new Int32Array(total);
  const weights = new Float64Array(total);
  for (let i = 0; i < ids.length; i++) {
    let k = offsets[i]!;
    for (const [dst, w] of [...(edges.get(i) ?? new Map<number, number>())].sort((a, b) => a[0] - b[0])) {
      targets[k] = dst;
      weights[k++] = w;
      outWeight[i] += w;
    }
  }
  return { ids, offsets, targets, weights, outWeight };
}

export function pageRank(g: FileGraph, focus: readonly number[] = [], iterations = 40, damping = 0.85): Map<number, number> {
  const n = g.ids.length;
  const out = new Map<number, number>();
  if (n === 0) return out;
  const pos = new Map(g.ids.map((id, i) => [id, i]));
  const pers = new Float64Array(n);
  const focusPos = focus.map((id) => pos.get(id)).filter((p): p is number => p !== undefined);
  if (focusPos.length > 0) for (const p of focusPos) pers[p] = 1 / focusPos.length;
  else pers.fill(1 / n);
  let rank = Float64Array.from(pers);
  for (let it = 0; it < iterations; it++) {
    const next = new Float64Array(n);
    let dangling = 0;
    for (let i = 0; i < n; i++) {
      const r = rank[i]!;
      if (g.outWeight[i] === 0) {
        dangling += r;
        continue;
      }
      for (let k = g.offsets[i]!; k < g.offsets[i + 1]!; k++) next[g.targets[k]!] += (damping * r * g.weights[k]!) / g.outWeight[i]!;
    }
    for (let i = 0; i < n; i++) next[i] += (1 - damping + damping * dangling) * pers[i]!;
    rank = next;
  }
  g.ids.forEach((id, i) => out.set(id, rank[i]!));
  return out;
}
