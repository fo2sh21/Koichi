import { scrubStringWithFlag, stripTerminalEscapes } from "../../core/scrub.ts";
import { cleanText } from "../recall/fts.ts";
import type { FoldEntry, FoldEvent } from "./index-build.ts";

export interface HistoryFilter {
  kind?: FoldEntry["kind"];
  path?: string;
  text?: string;
  seqFrom?: number;
  seqTo?: number;
}

function haystack(e: FoldEntry): string {
  switch (e.kind) {
    case "read":
    case "edit":
      return e.path;
    case "cmd":
      return e.command;
    case "error":
      return `${e.tool} ${e.first}`;
    case "verifier":
      return e.paths.join(" ");
    case "approval":
      return `${e.tool} ${e.reason ?? ""}`;
    case "todo":
      return e.items.map((i) => i.content).join(" ");
    case "checkpoint":
      return e.label;
  }
}

const norm = (s: string): string => s.replaceAll("\\", "/").toLowerCase();

export function historyFind(entries: readonly FoldEntry[], f: HistoryFilter, limit = 20): FoldEntry[] {
  const out: FoldEntry[] = [];
  for (const e of entries) {
    if (f.kind !== undefined && e.kind !== f.kind) continue;
    if (f.seqFrom !== undefined && e.seq < f.seqFrom) continue;
    if (f.seqTo !== undefined && e.seq > f.seqTo) continue;
    if (f.path !== undefined && !((e.kind === "read" || e.kind === "edit") && norm(e.path).endsWith(norm(f.path)))) continue;
    if (f.text !== undefined && !norm(haystack(e)).includes(norm(f.text))) continue;
    out.push(e);
  }
  return out.slice(-limit);
}

export interface Expanded {
  seq: number;
  kind: string;
  content: string;
  offset: number;
  total: number;
  truncated: boolean;
  matches?: number;
}

export interface ExpandOptions {
  offset?: number;
  grep?: string;
  around?: number;
}

const SEP = "\n...\n";

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function grepWindows(text: string, needle: string, around: number, cap: number): { content: string; matches: number; truncated: boolean } {
  const re = new RegExp(escapeRegExp(needle), "gi");
  const parts: string[] = [];
  let matches = 0;
  let used = 0;
  let lastEnd = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    matches++;
    const at = m.index;
    const len = m[0].length;
    if (len === 0) {
      re.lastIndex++;
      continue;
    }
    const from = Math.max(at - around, lastEnd);
    const to = Math.min(text.length, at + len + around);
    if (to <= from) continue;
    const piece = `@${from}: ${text.slice(from, to)}`;
    const sepLen = parts.length > 0 ? SEP.length : 0;
    if (used + sepLen + piece.length > cap) {
      if (parts.length === 0) return { content: piece.slice(0, cap), matches, truncated: true };
      return { content: parts.join(SEP), matches, truncated: true };
    }
    parts.push(piece);
    used += sepLen + piece.length;
    lastEnd = to;
  }
  return { content: parts.join(SEP), matches, truncated: false };
}

export type Paged = Omit<Expanded, "seq" | "kind">;

export function pageText(text: string, cap: number, opts: ExpandOptions = {}): Paged {
  const total = text.length;
  if (opts.grep !== undefined && opts.grep.length > 0) {
    const g = grepWindows(text, opts.grep, opts.around ?? 300, cap);
    return { content: g.content, offset: 0, total, truncated: g.truncated, matches: g.matches };
  }
  const offset = Math.min(Math.max(0, Math.floor(opts.offset ?? 0)), total);
  return { content: text.slice(offset, offset + cap), offset, total, truncated: offset + cap < total };
}

function stripEscapesDeep(v: unknown, state: { changed: boolean }): unknown {
  if (typeof v === "string") {
    const out = stripTerminalEscapes(v);
    if (out !== v) state.changed = true;
    return out;
  }
  if (Array.isArray(v)) return v.map((x) => stripEscapesDeep(x, state));
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = Object.create(null);
    for (const [k, val] of Object.entries(v)) {
      const nk = stripTerminalEscapes(k);
      if (nk !== k) state.changed = true;
      out[nk] = stripEscapesDeep(val, state);
    }
    return out;
  }
  return v;
}

function cleanPayload(payload: string): string {
  const scrubbed = cleanText(payload);
  const trimmed = scrubbed.trim();
  if (!/\\u00[0-9a-f]{2}/i.test(scrubbed)) return scrubbed;
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return scrubbed;
  try {
    const state = { changed: false };
    const cleaned = stripEscapesDeep(JSON.parse(scrubbed), state);
    return state.changed ? scrubStringWithFlag(JSON.stringify(cleaned)).out : scrubbed;
  } catch {
    return scrubbed;
  }
}

export function historyExpand(events: readonly FoldEvent[], seq: number, cap = 8_000, opts: ExpandOptions = {}): Expanded | null {
  const e = events.find((x) => x.seq === seq);
  if (!e) return null;
  return { seq, kind: e.kind, ...pageText(cleanPayload(e.payload), cap, opts) };
}
