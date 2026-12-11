import type { SqlDb as Database } from "../../core/sqlite.ts";
import { rewriteTranscript, type TranscriptEntry } from "../../core/transcript.ts";
import { chainHistory } from "../fold/chain.ts";
import type { FoldEvent } from "../fold/index-build.ts";
import { liveRows, type LiveRow } from "../mask.ts";
import { STASH_MARK } from "../recall/handles.ts";
import { transcriptIndex } from "../recall/transcript-index.ts";

export const STALE_READ_MARK = "[Stale read of ";

export function normalizeStalePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
}

export interface StaleResultInfo {
  seq: number;
  tool: string;
  path: string;
  ok: boolean;
  fullRead: boolean;
  edit: boolean;
}

export interface StaleReadStub {
  index: number;
  callId: string;
  path: string;
  oldSeq: number;
  newSeq: number;
  kind: "read" | "edit";
  stub: string;
}

const EDIT_TOOLS = new Set(["edit_file", "write_file", "hashline_edit"]);
const LINES_RE = /^(\d+)-(\d+) of (\d+)\+?$/;

function parsePayload(e: FoldEvent): Record<string, unknown> {
  try {
    const v = JSON.parse(e.payload) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function strVal(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

function isFullReadOutput(out: Record<string, unknown>): boolean {
  if (out["outline"] === true || out["unchanged"] === true || out["truncated"] === true) return false;
  const lines = out["lines"];
  if (lines === undefined) return true;
  if (typeof lines !== "string") return false;
  const m = LINES_RE.exec(lines.trim());
  if (!m) return false;
  return m[1] === "1" && m[2] === m[3];
}

export function staleResultsFromEvents(events: readonly FoldEvent[]): StaleResultInfo[] {
  const proposals = new Map<number, { tool: string; args: Record<string, unknown> }>();
  const out: StaleResultInfo[] = [];
  for (const e of events) {
    const p = parsePayload(e);
    if (e.kind === "tool.proposed") {
      const tool = strVal(p["tool"]) ?? "?";
      const args = typeof p["args"] === "object" && p["args"] !== null ? (p["args"] as Record<string, unknown>) : {};
      proposals.set(e.id, { tool, args });
    } else if (e.kind === "tool.result") {
      const prop = typeof p["proposalId"] === "number" ? proposals.get(p["proposalId"]) : undefined;
      const tool = strVal(p["tool"]) ?? prop?.tool ?? "?";
      const args = prop?.args ?? {};
      const failed = p["error"] !== undefined || p["ok"] === false;
      const ok = !failed;
      const rawOut = typeof p["output"] === "object" && p["output"] !== null ? (p["output"] as Record<string, unknown>) : {};
      const rawPath = strVal(rawOut["path"]) ?? strVal(args["path"]);
      if (rawPath === undefined) continue;
      const path = normalizeStalePath(rawPath);
      const edit = ok && EDIT_TOOLS.has(tool);
      const fullRead = ok && tool === "read_file" && isFullReadOutput(rawOut);
      out.push({ seq: e.seq, tool, path, ok, fullRead, edit });
    }
  }
  out.sort((a, b) => a.seq - b.seq);
  return out;
}

function groupStarts(rows: readonly LiveRow[]): { start: number; end: number }[] {
  const groups: { start: number; end: number }[] = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.item.kind !== "assistant") continue;
    const ids = new Set(r.item.toolCalls.map((c) => c.id));
    let end = i;
    while (end + 1 < rows.length) {
      const next = rows[end + 1]!.item;
      if (next.kind !== "tool_result" || !ids.has(next.toolCallId)) break;
      end++;
    }
    groups.push({ start: i, end });
    i = end;
  }
  return groups;
}

export function planStaleReads(
  rows: readonly LiveRow[],
  all: readonly StaleResultInfo[],
  resultSeqByCall: ReadonlyMap<string, number>,
  opts: { expandTool: boolean },
): StaleReadStub[] {
  const groups = groupStarts(rows);
  const protectedFrom = groups.length > 0 ? groups[groups.length - 1]!.start : rows.length;
  const bySeq = new Map<number, StaleResultInfo>();
  for (const r of all) if (!bySeq.has(r.seq)) bySeq.set(r.seq, r);
  const laterByPath = new Map<string, StaleResultInfo[]>();
  for (const r of all) {
    if (!r.ok || (!r.edit && !r.fullRead)) continue;
    const list = laterByPath.get(r.path);
    if (list) list.push(r);
    else laterByPath.set(r.path, [r]);
  }
  const stubs: StaleReadStub[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (i >= protectedFrom) break;
    const r = rows[i]!;
    if (r.item.kind !== "tool_result") continue;
    if (r.item.synthetic || r.item.masked) continue;
    if (r.item.content.startsWith(STASH_MARK) || r.item.content.startsWith(STALE_READ_MARK)) continue;
    if (!r.item.ok) continue;
    const oldSeq = resultSeqByCall.get(r.item.toolCallId);
    if (oldSeq === undefined) continue;
    const self = bySeq.get(oldSeq);
    if (!self || self.tool !== "read_file" || !self.ok) continue;
    const candidates = laterByPath.get(self.path);
    if (!candidates) continue;
    let hit: StaleResultInfo | undefined;
    for (const c of candidates) {
      if (c.seq > oldSeq) {
        hit = c;
        break;
      }
    }
    if (!hit) continue;
    const kind = hit.edit ? "edit" : "read";
    const tail = opts.expandTool ? `history_expand(${oldSeq}) shows it.]` : `Read the file again if you need it.]`;
    const stub = `[Stale read of ${self.path} (event #${oldSeq}), superseded by the ${kind} at #${hit.seq}. ${tail}`;
    if (stub.length >= r.item.content.length) continue;
    stubs.push({ index: i, callId: r.item.toolCallId, path: self.path, oldSeq, newSeq: hit.seq, kind, stub });
  }
  return stubs;
}

export function applyStaleReads(db: Database, runId: string, opts: { expandTool: boolean }): number | undefined {
  const h = chainHistory(db, runId);
  const rows = liveRows(db, runId);
  const ix = transcriptIndex(db, h);
  const all = staleResultsFromEvents(h.events);
  const stubs = planStaleReads(rows, all, ix.resultSeqByCall, opts);
  if (stubs.length === 0) return undefined;
  const replace = new Map<number, TranscriptEntry>();
  for (const s of stubs) {
    const r = rows[s.index]!;
    if (r.item.kind !== "tool_result") continue;
    replace.set(s.index, { source: "harness", item: { kind: "tool_result", toolCallId: r.item.toolCallId, ok: r.item.ok, content: s.stub } });
  }
  const first = Math.min(...replace.keys());
  const entries: TranscriptEntry[] = [];
  for (let i = first; i < rows.length; i++) {
    const hit = replace.get(i);
    entries.push(hit ?? { source: rows[i]!.source, item: rows[i]!.item });
  }
  const { event } = rewriteTranscript(db, runId, {
    kind: "stale_read",
    reason: `trimmed ${stubs.length} stale reads`,
    supersedes: rows.slice(first).map((r) => ({ seq: r.seq, idx: r.idx })),
    entries,
  });
  return event.seq;
}
