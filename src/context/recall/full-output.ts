import { readDbBlob } from "../../core/db-blobs.ts";
import type { SqlDb } from "../../core/sqlite.ts";
import type { FoldEvent } from "../fold/index-build.ts";

const MARK = "full output in blob ";
const MARK_RE = /\n\[… (\d+) bytes dropped; full output in blob ([0-9a-f]{64})\]\n/g;
const MAX_MARKS = 20;

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// Output text can contain a copied marker, so a blob counts only when cutting it gives exactly this text.
function isCutOf(short: string, full: string, ref: string): boolean {
  for (const m of short.matchAll(MARK_RE)) {
    if (m[2] !== ref) continue;
    const head = short.slice(0, m.index);
    const tail = short.slice(m.index + m[0].length);
    if (full.startsWith(head) && full.endsWith(tail) && bytes(full) - bytes(head) - bytes(tail) === Number(m[1])) return true;
  }
  return false;
}

function matches(short: unknown, full: unknown, text: string, ref: string): boolean {
  if (typeof short === "string") return isCutOf(short, typeof full === "string" ? full : text, ref);
  if (!isRecord(short) || !isRecord(full)) return false;
  const keys = Object.keys(short);
  if (keys.length !== Object.keys(full).length) return false;
  let cut = false;
  for (const k of keys) {
    const a = short[k];
    const b = full[k];
    if (JSON.stringify(a) === JSON.stringify(b)) continue;
    if (typeof a !== "string" || typeof b !== "string" || !isCutOf(a, b, ref)) return false;
    cut = true;
  }
  return cut;
}

/** The event with its whole output, when the recorded one was cut and the rest is in the blob store. */
export function withFullOutput(db: SqlDb, e: FoldEvent): FoldEvent {
  if (e.kind !== "tool.result" || !e.payload.includes(MARK)) return e;
  let payload: Record<string, unknown>;
  try {
    const p = JSON.parse(e.payload) as unknown;
    if (!isRecord(p)) return e;
    payload = p;
  } catch {
    return e;
  }
  const output = payload["output"];
  const refs = new Set<string>();
  for (const s of isRecord(output) ? Object.values(output) : [output]) {
    if (typeof s !== "string") continue;
    for (const m of s.matchAll(MARK_RE)) {
      if (refs.size < MAX_MARKS) refs.add(m[2]!);
    }
  }
  for (const ref of refs) {
    try {
      const text = readDbBlob(db, ref).toString("utf8");
      const full = JSON.parse(text) as unknown;
      if (matches(output, full, text, ref)) return { ...e, payload: JSON.stringify({ ...payload, output: full }) };
    } catch {
      continue;
    }
  }
  return e;
}
