import { isAbsolute } from "node:path";
import { relOf } from "../../index/eligible.ts";
import { indexServiceFor } from "../../index/services.ts";
import type { FoldEntry } from "./index-build.ts";
import { escapeCarryFraming } from "./read-carry.ts";

export const RANGES_MAX_FILES = 40;
export const RANGES_MAX_SYMBOLS = 12;

const OPEN = "<read-ranges>";
const CLOSE = "</read-ranges>";
const HINT = "Files read before this summary, newest first. Re-read only the needed range with read_file and start_line/end_line.";

export type SymbolLookup = (path: string) => readonly string[] | null | undefined;

export function mergeLineRanges(lines: readonly (string | undefined)[]): "whole" | string {
  if (lines.length === 0 || lines.some((l) => l === undefined)) return "whole";
  const spans: [number, number][] = [];
  for (const raw of lines) {
    const text = raw!.split(/\bof\b/i)[0]!;
    const pair = /(\d+)\s*-\s*(\d+)/.exec(text);
    const single = pair ? null : /(\d+)/.exec(text);
    const from = pair ? Number(pair[1]) : single ? Number(single[1]) : NaN;
    const to = pair ? Number(pair[2]) : from;
    if (!Number.isFinite(from) || !Number.isFinite(to)) return "whole";
    spans.push([Math.min(from, to), Math.max(from, to)]);
  }
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const [from, to] of spans) {
    const last = merged[merged.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else merged.push([from, to]);
  }
  return merged.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(", ");
}

function symbolNames(lookup: SymbolLookup | undefined, path: string): string[] {
  if (!lookup) return [];
  try {
    const got = lookup(path) ?? [];
    const names: string[] = [];
    for (const name of got) {
      if (typeof name !== "string") continue;
      const trimmed = name.trim();
      if (trimmed.length > 0 && !names.includes(trimmed)) names.push(trimmed);
      if (names.length >= RANGES_MAX_SYMBOLS) break;
    }
    return names;
  } catch {
    return [];
  }
}

export function readRangesBlock(entries: readonly FoldEntry[], symbols?: SymbolLookup): string {
  const files = new Map<string, { path: string; seq: number; lines: (string | undefined)[] }>();
  for (const e of entries) {
    if (e.kind !== "read") continue;
    const key = e.path.replaceAll("\\", "/").toLowerCase();
    const prev = files.get(key);
    if (prev === undefined) {
      files.set(key, { path: e.path, seq: e.seq, lines: [e.lines] });
      continue;
    }
    prev.lines.push(e.lines);
    if (e.seq >= prev.seq) {
      prev.seq = e.seq;
      prev.path = e.path;
    }
  }
  if (files.size === 0) return "";
  const ordered = [...files.values()].sort((a, b) => b.seq - a.seq).slice(0, RANGES_MAX_FILES);
  const rows = ordered.map((f) => {
    const merged = mergeLineRanges(f.lines);
    const range = merged === "whole" ? "whole file" : `lines ${merged}`;
    const names = symbolNames(symbols, f.path);
    const sym = names.length > 0 ? `  symbols: ${names.join(", ")}` : "";
    return `${f.path}: ${range}${sym}`;
  });
  return [HINT, ...rows].join("\n");
}

export function outlineSymbolsFromIndex(projectRoot: string, stateDir: string | undefined, path: string): string[] | null {
  if (!stateDir) return null;
  try {
    const rel = isAbsolute(path) ? relOf(projectRoot, path) : path.replaceAll("\\", "/").replace(/^\.\//, "");
    if (rel === null) return null;
    const svc = indexServiceFor(projectRoot, stateDir);
    const file = svc.db.query("SELECT id FROM files WHERE path = ?").get(rel) as { id: number } | null;
    if (!file) return null;
    const rows = svc.db
      .query("SELECT nm.text AS name FROM nodes n JOIN names nm ON nm.id = n.name_id WHERE n.file_id = ? AND n.parent_id IS NULL AND n.local = 0 ORDER BY n.start_off")
      .all(file.id) as { name: string }[];
    return [...new Set(rows.map((r) => r.name))].slice(0, RANGES_MAX_SYMBOLS);
  } catch {
    return null;
  }
}

export function appendReadRanges(text: string, block: string): string {
  if (block === "") return text;
  const safe = escapeCarryFraming(block, OPEN, CLOSE);
  return `${text}\n\n${OPEN}\n${safe}\n${CLOSE}`;
}

export function stripReadRanges(text: string): string {
  return text.replace(/\n*<read-ranges>[\s\S]*?<\/read-ranges>\n*/g, "");
}
