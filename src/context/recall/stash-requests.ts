import type { SqlDb as Database } from "../../core/sqlite.ts";
import { loadTranscriptItem, type TranscriptItem } from "../../core/transcript.ts";
import type { ChainHistory } from "../fold/chain.ts";
import type { FoldEvent } from "../fold/index-build.ts";
import { chainHops } from "../fold/hops.ts";
import { cleanText } from "./fts.ts";
import { foldRecords, oneLine, renderOutput } from "./handles.ts";
import { transcriptIndex } from "./transcript-index.ts";

export type Handle = { kind: "o"; seq: number } | { kind: "f" | "s"; from: number; to: number };

export function parseHandle(raw: string): Handle | null {
  const m = /^(o|f|s)(\d+)(?:-[fs]?(\d+))?$/.exec(raw.trim());
  if (m === null) return null;
  const a = Number(m[2]);
  if (m[1] === "o") return m[3] === undefined ? { kind: "o", seq: a } : null;
  const b = m[3] !== undefined ? Number(m[3]) : a;
  if (m[1] === "s" && m[3] === undefined) return null;
  return b < a ? null : { kind: m[1] as "f" | "s", from: a, to: b };
}

export function spanRange(h: ChainHistory, handle: Handle): { from: number; to: number } | null {
  if (handle.kind === "o") return { from: handle.seq, to: handle.seq + 1 };
  if (handle.kind === "s") return { from: handle.from, to: handle.to };
  const folds = foldRecords(h).slice(handle.from - 1, handle.to);
  if (handle.from < 1 || folds.length === 0) return null;
  return { from: folds[0]!.seqFrom, to: folds[folds.length - 1]!.seqTo };
}

function spanSelection(db: Database, h: ChainHistory, from: number, to: number) {
  const { rows } = transcriptIndex(db, h);
  const items = new Map<number, TranscriptItem>();
  const asstOf = new Map<string, number>();
  const resultsOf = new Map<string, number[]>();
  rows.forEach((r, i) => {
    if (r.kind === "assistant") {
      const it = loadTranscriptItem(db, r.blobRef);
      items.set(i, it);
      if (it.kind === "assistant") for (const c of it.toolCalls) asstOf.set(c.id, i);
    } else if (r.kind === "tool_result" && r.callId !== null) {
      resultsOf.set(r.callId, [...(resultsOf.get(r.callId) ?? []), i]);
    }
  });
  const results = new Map(h.events.filter((e) => e.kind === "tool.result").map((e) => [e.seq, e]));
  const keep = new Set<number>();
  rows.forEach((r, i) => {
    const seq = r.kind === "tool_result" && results.has(r.seq - 1) ? r.seq - 1 : r.seq;
    if (seq < from || seq > to) return;
    keep.add(i);
    const a = r.kind === "assistant" ? i : r.callId !== null ? asstOf.get(r.callId) : undefined;
    const it = a !== undefined ? items.get(a) : undefined;
    if (a === undefined || it?.kind !== "assistant") return;
    keep.add(a);
    for (const c of it.toolCalls) for (const j of resultsOf.get(c.id) ?? []) keep.add(j);
  });
  const indices = [...keep].sort((x, y) => x - y);
  return { rows, items, results, indices };
}

export function spanResultTaint(db: Database, h: ChainHistory, from: number, to: number): { events: FoldEvent[]; hasExternalItem: boolean } {
  const { rows, results, indices } = spanSelection(db, h, from, to);
  const events: FoldEvent[] = [];
  let hasExternalItem = false;
  for (const i of indices) {
    const r = rows[i]!;
    if (r.kind !== "tool_result") continue;
    if (r.source === "external") hasExternalItem = true;
    const ev = results.get(r.seq - 1);
    if (ev) events.push(ev);
  }
  return { events, hasExternalItem };
}

// Snaps to whole call groups, the same unit applyStashes folds, so an expansion shows everything its stub replaced.
export function renderSpanVerbatim(db: Database, h: ChainHistory, from: number, to: number): string {
  const { rows, items, results, indices } = spanSelection(db, h, from, to);
  const parts: string[] = [];
  for (const i of indices) {
    const r = rows[i]!;
    const item = items.get(i) ?? loadTranscriptItem(db, r.blobRef);
    if (item.kind === "assistant") {
      const calls = item.toolCalls.map((c) => `-> ${c.name} ${cleanText(JSON.stringify(c.args ?? {})).slice(0, 300)}`);
      parts.push([`#${r.seq} assistant${item.text.length > 0 ? `: ${item.text}` : ""}`, ...calls].join("\n"));
    } else if (item.kind === "tool_result") {
      const ev = results.get(r.seq - 1);
      parts.push(`#${r.seq} result\n${ev ? renderOutput(ev) : item.content}`);
    } else if (item.kind === "user_text") {
      parts.push(`#${r.seq} user: ${item.text}`);
    }
  }
  return cleanText(parts.join("\n\n"));
}

export interface FoldRequest {
  seq: number;
  handle: string;
  target: Handle;
  span: { from: number; to: number } | null;
  label: string;
  applied: boolean;
}

export function foldRequests(db: Database, runId: string): FoldRequest[] {
  const hops = chainHops(db, runId);
  let lastFold: number | null = null;
  for (const hop of hops) {
    const row = db
      .query("SELECT MAX(seq) AS seq FROM events WHERE run_id = ? AND seq < ? AND kind = 'transcript.rewrite' AND payload LIKE '%\"kind\":\"fold\"%'")
      .get(hop.runId, hop.until) as { seq: number | null };
    if (row.seq !== null) lastFold = Math.max(lastFold ?? -Infinity, hop.base + row.seq);
  }
  const proposals = new Map<number, Record<string, unknown>>();
  const out: FoldRequest[] = [];
  for (const hop of hops) {
    const rows = db
      .query("SELECT id, seq, kind, payload FROM events WHERE run_id = ? AND seq < ? AND kind IN ('tool.proposed', 'tool.result') AND payload LIKE '%context_fold%' ORDER BY seq")
      .all(hop.runId, hop.until) as { id: number; seq: number; kind: string; payload: string }[];
    for (const r of rows) {
      let p: Record<string, unknown>;
      try {
        p = JSON.parse(r.payload) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (p["tool"] !== "context_fold") continue;
      if (r.kind === "tool.proposed") {
        proposals.set(r.id, (p["args"] ?? {}) as Record<string, unknown>);
        continue;
      }
      const args = typeof p["proposalId"] === "number" ? proposals.get(p["proposalId"]) : undefined;
      const output = p["output"] as { queued?: unknown; handle?: unknown; span?: unknown } | undefined;
      if (p["ok"] !== true || !args || output?.queued !== true || typeof output.handle !== "string") continue;
      const target = parseHandle(output.handle);
      if (target === null) continue;
      const s = typeof output.span === "string" ? parseHandle(output.span) : null;
      const seq = hop.base + r.seq;
      out.push({
        seq,
        handle: output.handle,
        target,
        span: s !== null && s.kind === "s" ? { from: s.from, to: s.to } : null,
        label: typeof args["label"] === "string" ? oneLine(cleanText(args["label"])) : "",
        applied: lastFold !== null && lastFold > seq,
      });
    }
  }
  return out;
}
