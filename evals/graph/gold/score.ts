import type { GoldDef, GoldRef } from "./types.ts";

export interface KindScore {
  recall: number;
  precision: number;
  gold: number;
  predicted: number;
}

export interface DefScore {
  recall: number;
  precision: number;
  matched: number;
  kindMismatch: number;
  missed: GoldDef[];
  extra: GoldDef[];
  perKind: Record<string, KindScore>;
}

export interface RefScore {
  precision: number;
  recall: number;
  matched: number;
  gold: number;
  predicted: number;
}

function defKey(d: GoldDef): string {
  return `${d.file}\n${d.name}\n${d.line}`;
}

export function scoreDefs(predicted: GoldDef[], gold: GoldDef[], opts?: { includeLocal?: boolean }): DefScore {
  const includeLocal = opts?.includeLocal ?? false;
  const g = includeLocal ? gold : gold.filter((d) => !d.local);
  const goldByKey = new Map<string, GoldDef>();
  for (const d of g) if (!goldByKey.has(defKey(d))) goldByKey.set(defKey(d), d);
  const predByKey = new Map<string, GoldDef>();
  for (const d of predicted) if (!predByKey.has(defKey(d))) predByKey.set(defKey(d), d);
  const missed: GoldDef[] = [];
  let kindMismatch = 0;
  for (const [k, d] of goldByKey) {
    const p = predByKey.get(k);
    if (!p) missed.push(d);
    else if (p.kind !== d.kind) kindMismatch++;
  }
  const extra: GoldDef[] = [];
  for (const [k, d] of predByKey) if (!goldByKey.has(k)) extra.push(d);
  const matched = goldByKey.size - missed.length;
  const perKind: Record<string, KindScore> = {};
  const kinds = new Set<string>([...goldByKey.values()].map((d) => d.kind).concat([...predByKey.values()].map((d) => d.kind)));
  for (const k of kinds) {
    const gg = [...goldByKey.values()].filter((d) => d.kind === k).length;
    const pp = [...predByKey.values()].filter((d) => d.kind === k).length;
    const mm = [...goldByKey.values()].filter((d) => d.kind === k && predByKey.has(defKey(d))).length;
    perKind[k] = { recall: gg === 0 ? 1 : mm / gg, precision: pp === 0 ? 1 : mm / pp, gold: gg, predicted: pp };
  }
  return {
    recall: goldByKey.size === 0 ? 1 : matched / goldByKey.size,
    precision: predByKey.size === 0 ? 1 : matched / predByKey.size,
    matched,
    kindMismatch,
    missed,
    extra,
    perKind,
  };
}

function refKey(r: GoldRef): string {
  return `${r.file}\n${r.line}`;
}

export function scoreRefs(predicted: GoldRef[], gold: GoldRef[]): RefScore {
  const g = new Set(gold.map(refKey));
  const p = new Set(predicted.map(refKey));
  let matched = 0;
  for (const k of p) if (g.has(k)) matched++;
  return {
    precision: p.size === 0 ? 1 : matched / p.size,
    recall: g.size === 0 ? 1 : matched / g.size,
    matched,
    gold: g.size,
    predicted: p.size,
  };
}

export function recallAt(rankedFiles: string[], goldFiles: string[], k: number): number {
  if (goldFiles.length === 0) return 1;
  const gold = new Set(goldFiles);
  const top = rankedFiles.slice(0, Math.max(0, k));
  let hit = 0;
  for (const f of top) if (gold.has(f)) hit++;
  return hit / gold.size;
}
