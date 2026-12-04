export const HEX64 = /^[0-9a-f]{64}$/;
export const REF_KEY = /(blobRef|BlobRef|treeRef|TreeRef|manifestRef|ManifestRef|sha256|Sha256)$/;
const EVENT_KEY = /(^e|E)ventIds?$/;
const CKPT_KEY = /(^c|C)heckpointIds?$/;
// Bounds and cursors may name ids that are not rows of this session.
const BOUND_KEY = /^(max|first|after|last|until|before)[A-Z]/;

export interface Remap {
  eventDelta: number;
  ckptDelta: number;
  events: ReadonlySet<number>;
  ckpts: ReadonlySet<number>;
  hashes: ReadonlyMap<string, string>;
  roots: readonly string[];
  newRoot: string | null;
  dangling: string[];
}

export function identityRemap(events: ReadonlySet<number>, ckpts: ReadonlySet<number>, hashes: ReadonlyMap<string, string> = new Map()): Remap {
  return { eventDelta: 0, ckptDelta: 0, events, ckpts, hashes, roots: [], newRoot: null, dangling: [] };
}

function sameHead(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function mapRoot(s: string, roots: readonly string[], newRoot: string | null): string {
  if (newRoot === null) return s;
  for (const r of roots) {
    if (r.length === 0 || !sameHead(s.slice(0, r.length), r)) continue;
    const rest = s.slice(r.length);
    if (rest === "" || rest[0] === "/" || rest[0] === "\\") return newRoot + rest;
  }
  return s;
}

function shiftId(v: unknown, key: string, delta: number, set: ReadonlySet<number>, r: Remap): unknown {
  const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : null;
  if (n === null || !Number.isSafeInteger(n)) return v;
  if (!set.has(n) && !BOUND_KEY.test(key)) r.dangling.push(`${key}=${n}`);
  const out = n + delta;
  return typeof v === "number" ? out : String(out);
}

export function rewriteValue(v: unknown, r: Remap, key = ""): unknown {
  const idKind = EVENT_KEY.test(key) ? "event" : CKPT_KEY.test(key) ? "ckpt" : null;
  if (idKind !== null) {
    const delta = idKind === "event" ? r.eventDelta : r.ckptDelta;
    const set = idKind === "event" ? r.events : r.ckpts;
    if (Array.isArray(v)) return v.map((x) => shiftId(x, key, delta, set, r));
    if (typeof v === "number" || typeof v === "string") return shiftId(v, key, delta, set, r);
  }
  if (typeof v === "string") {
    if (HEX64.test(v)) return r.hashes.get(v) ?? v;
    return mapRoot(v, r.roots, r.newRoot);
  }
  if (Array.isArray(v)) return v.map((x) => rewriteValue(x, r, key));
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[mapRoot(k, r.roots, r.newRoot)] = rewriteValue(x, r, k);
    return out;
  }
  return v;
}

export function collectRefs(v: unknown, out: Set<string>, key = ""): void {
  if (typeof v === "string") {
    if (REF_KEY.test(key) && HEX64.test(v)) out.add(v);
    return;
  }
  if (Array.isArray(v)) {
    for (const x of v) collectRefs(x, out, key);
    return;
  }
  if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) collectRefs(x, out, k);
  }
}

export const PRE_RESTORE = /^PRE_RESTORE_(\d+)$/;
