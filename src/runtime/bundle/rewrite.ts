export const HEX64 = /^[0-9a-f]{64}$/;
export const REF_KEY = /(blobRef|BlobRef|treeRef|TreeRef|manifestRef|ManifestRef|sha256|Sha256)$/;
const EVENT_KEY = /(^e|E)ventIds?$/;
const CKPT_KEY = /(^c|C)heckpointIds?$/;
// Bounds and cursors may name ids that are not rows of this session.
const BOUND_KEY = /^(max|first|after|last|until|before)[A-Z]/;
// Tool and model values: ids and refs inside them are data, not harness links.
const DATA_KEY = new Set(["args", "input", "output"]);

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

export function rewriteValue(v: unknown, r: Remap, key = "", data = false): unknown {
  const idKind = data ? null : EVENT_KEY.test(key) ? "event" : CKPT_KEY.test(key) ? "ckpt" : null;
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
  if (Array.isArray(v)) return v.map((x) => rewriteValue(x, r, key, data));
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[mapRoot(k, r.roots, r.newRoot)] = rewriteValue(x, r, k, data || DATA_KEY.has(k));
    return out;
  }
  return v;
}

export function replaceHashes(v: unknown, map: ReadonlyMap<string, string>): { value: unknown; changed: boolean } {
  let changed = false;
  const walk = (x: unknown): unknown => {
    if (typeof x === "string") {
      const n = HEX64.test(x) ? map.get(x) : undefined;
      if (n === undefined) return x;
      changed = true;
      return n;
    }
    if (Array.isArray(x)) return x.map(walk);
    if (x !== null && typeof x === "object") return Object.fromEntries(Object.entries(x as Record<string, unknown>).map(([k, y]) => [k, walk(y)]));
    return x;
  };
  const value = walk(v);
  return { value, changed };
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
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) if (k !== "args" && k !== "input") collectRefs(x, out, k);
  }
}

export const PRE_RESTORE = /^PRE_RESTORE_(\d+)$/;

const RUN_LINK_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
  ["session.handover", ["fromRunId", "runId"]],
  ["session.forked", ["fromSessionId", "runId"]],
  ["session.turn_started", ["runId"]],
  ["session.turn_ended", ["runId"]],
  ["session.rewound", ["runId"]],
  ["session.files_restored", ["runId"]],
  ["session.rewind_memory", ["runId"]],
]);

export function danglingRunLinks(kind: string, payload: unknown, runIds: ReadonlySet<string>): string[] {
  const keys = RUN_LINK_KEYS.get(kind);
  if (!keys || payload === null || typeof payload !== "object" || Array.isArray(payload)) return [];
  const obj = payload as Record<string, unknown>;
  const out: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && !runIds.has(v)) out.push(`${k}=${v}`);
  }
  return out;
}
