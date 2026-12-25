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

function resultsForPath(entries: readonly FoldEntry[], events: readonly FoldEvent[], path: string): Set<number> {
  const seqs = new Set(historyFind(entries, { path }, Infinity).map((e) => e.seq));
  // A failed read or edit has no read/edit entry, so its path is only in the call's arguments.
  const calls = new Set<number>();
  for (const e of events) {
    if (e.kind !== "tool.proposed" && e.kind !== "tool.result") continue;
    let p: { args?: { path?: unknown } | null; proposalId?: unknown } | null;
    try {
      p = JSON.parse(e.payload) as typeof p;
    } catch {
      continue;
    }
    if (e.kind === "tool.proposed") {
      const arg = p?.args?.path;
      if (typeof arg === "string" && norm(arg).endsWith(norm(path))) calls.add(e.id);
    } else if (typeof p?.proposalId === "number" && calls.has(p.proposalId)) seqs.add(e.seq);
  }
  return seqs;
}

/** The events whose full output history_find may search under this filter. The taint check uses the same list. */
export function outputEvents(entries: readonly FoldEntry[], events: readonly FoldEvent[], f: HistoryFilter): FoldEvent[] {
  const kindSeqs = f.kind === undefined ? null : new Set(entries.filter((e) => e.kind === f.kind).map((e) => e.seq));
  const pathSeqs = f.path === undefined ? null : resultsForPath(entries, events, f.path);
  return events.filter(
    (e) =>
      (f.seqFrom === undefined || e.seq >= f.seqFrom) &&
      (f.seqTo === undefined || e.seq <= f.seqTo) &&
      (kindSeqs === null || kindSeqs.has(e.seq)) &&
      (pathSeqs === null || pathSeqs.has(e.seq)),
  );
}

export interface Expanded {
  seq: number;
  kind: string;
  content: string;
  offset: number;
  total: number;
  truncated: boolean;
  matches?: number;
  /** Where to continue: pass it as offset to get the matches that did not fit. */
  nextOffset?: number;
}

export interface ExpandOptions {
  offset?: number;
  grep?: string;
  around?: number;
}

const SEP = "\n...\n";

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

interface GrepPage {
  content: string;
  matches: number;
  nextOffset?: number;
}

function grepWindows(text: string, needle: string, around: number, cap: number, start: number): GrepPage {
  const re = new RegExp(escapeRegExp(needle), "gi");
  const parts: string[] = [];
  let matches = 0;
  let used = 0;
  let lastEnd = start;
  let nextOffset: number | undefined;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    matches++;
    const at = m.index;
    const len = m[0].length;
    if (nextOffset !== undefined || at < start) continue;
    const from = Math.max(at - around, lastEnd);
    const to = Math.min(text.length, at + len + around);
    if (to <= from) continue;
    const piece = `@${from}: ${text.slice(from, to)}`;
    const sepLen = parts.length > 0 ? SEP.length : 0;
    if (used + sepLen + piece.length > cap) {
      nextOffset = from;
      if (parts.length === 0) {
        parts.push(piece.slice(0, cap));
        nextOffset = to - Math.max(0, piece.length - cap);
      }
      continue;
    }
    parts.push(piece);
    used += sepLen + piece.length;
    lastEnd = to;
  }
  return { content: parts.join(SEP), matches, ...(nextOffset !== undefined ? { nextOffset } : {}) };
}

export type Paged = Omit<Expanded, "seq" | "kind">;

export function pageText(text: string, cap: number, opts: ExpandOptions = {}): Paged {
  const total = text.length;
  const offset = Math.min(Math.max(0, Math.floor(opts.offset ?? 0)), total);
  if (opts.grep !== undefined && opts.grep.length > 0) {
    const g = grepWindows(text, opts.grep, opts.around ?? 300, cap, offset);
    return { ...g, offset, total, truncated: g.nextOffset !== undefined };
  }
  return { content: text.slice(offset, offset + cap), offset, total, truncated: offset + cap < total };
}

/** What a tool answers about the page it shows. `matches` counts the whole text, not only this page. */
export function pageInfo(page: Paged): Record<string, number | boolean> {
  return {
    total: page.total,
    ...(page.matches !== undefined ? { matches: page.matches } : { from: page.offset, to: page.offset + page.content.length }),
    truncated: page.truncated,
    ...(page.nextOffset !== undefined ? { nextOffset: page.nextOffset } : {}),
  };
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
