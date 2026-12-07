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
  truncated: boolean;
}

export function historyExpand(events: readonly FoldEvent[], seq: number, cap = 8_000): Expanded | null {
  const e = events.find((x) => x.seq === seq);
  if (!e) return null;
  return { seq, kind: e.kind, content: e.payload.slice(0, cap), truncated: e.payload.length > cap };
}
