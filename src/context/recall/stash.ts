import type { SqlDb as Database } from "../../core/sqlite.ts";
import { loadTranscriptItem, rewriteTranscript, type TranscriptEntry, type TranscriptItem } from "../../core/transcript.ts";
import { chainHistory, type ChainHistory } from "../fold/chain.ts";
import { liveRows, type LiveRow } from "../mask.ts";
import { cleanText } from "./fts.ts";
import { approxTokens, foldRecords, oneLine, renderOutput, STASH_MARK } from "./handles.ts";
const EXPAND_TOOLS = new Set(["context_expand", "history_expand", "context_file"]);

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

interface AppendRow {
  seq: number;
  blobRef: string;
  kind: string;
  callId: string | null;
}

// Snaps to whole call groups, the same unit applyStashes folds, so an expansion shows everything its stub replaced.
export function renderSpanVerbatim(db: Database, runId: string, h: ChainHistory, from: number, to: number): string {
  const rows = db
    .query(
      "SELECT t.seq AS seq, t.blob_ref AS blobRef, t.item_kind AS kind, t.tool_call_id AS callId FROM proj_transcript t JOIN events e ON e.run_id = t.run_id AND e.seq = t.seq WHERE t.run_id = ? AND e.kind = 'transcript.append' ORDER BY t.seq, t.idx",
    )
    .all(runId) as AppendRow[];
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
  const lo = from - h.offset;
  const hi = to - h.offset;
  const keep = new Set<number>();
  rows.forEach((r, i) => {
    if (r.seq < lo || r.seq > hi) return;
    keep.add(i);
    const a = r.kind === "assistant" ? i : r.callId !== null ? asstOf.get(r.callId) : undefined;
    const it = a !== undefined ? items.get(a) : undefined;
    if (a === undefined || it?.kind !== "assistant") return;
    keep.add(a);
    for (const c of it.toolCalls) for (const j of resultsOf.get(c.id) ?? []) keep.add(j);
  });
  const results = new Map(h.events.filter((e) => e.kind === "tool.result").map((e) => [e.seq, e]));
  const parts: string[] = [];
  for (const i of [...keep].sort((x, y) => x - y)) {
    const r = rows[i]!;
    const item = items.get(i) ?? loadTranscriptItem(db, r.blobRef);
    if (item.kind === "assistant") {
      const calls = item.toolCalls.map((c) => `-> ${c.name} ${JSON.stringify(c.args ?? {}).slice(0, 300)}`);
      parts.push([`#${h.offset + r.seq} assistant${item.text.length > 0 ? `: ${item.text}` : ""}`, ...calls].join("\n"));
    } else if (item.kind === "tool_result") {
      const ev = results.get(h.offset + r.seq - 1);
      parts.push(`#${h.offset + r.seq} result\n${ev ? renderOutput(ev) : item.content}`);
    } else if (item.kind === "user_text") {
      parts.push(`#${h.offset + r.seq} user: ${item.text}`);
    }
  }
  return cleanText(parts.join("\n\n"));
}

interface Request {
  handle: string;
  target: Handle;
  label: string;
}

function foldRequests(db: Database, runId: string): Request[] {
  const rows = db
    .query("SELECT id, kind, payload FROM events WHERE run_id = ? AND kind IN ('tool.proposed', 'tool.result') AND payload LIKE '%context_fold%' ORDER BY seq")
    .all(runId) as { id: number; kind: string; payload: string }[];
  const proposals = new Map<number, Record<string, unknown>>();
  const out: Request[] = [];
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
    const output = p["output"] as { queued?: unknown; handle?: unknown } | undefined;
    if (p["ok"] !== true || !args || output?.queued !== true || typeof output.handle !== "string") continue;
    const target = parseHandle(output.handle);
    if (target === null) continue;
    out.push({ handle: output.handle, target, label: typeof args["label"] === "string" ? oneLine(cleanText(args["label"])) : "" });
  }
  return out;
}

interface Group {
  start: number;
  end: number;
  origins: number[];
  tools: string[];
  chars: number;
}

function groups(rows: readonly LiveRow[], originOf: (r: LiveRow) => number | undefined): Group[] {
  const out: Group[] = [];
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
    const span = rows.slice(i, end + 1);
    out.push({
      start: i,
      end,
      origins: span.map(originOf).filter((x): x is number => x !== undefined),
      tools: r.item.toolCalls.map((c) => c.name),
      chars: span.reduce((a, x) => a + (x.item.kind === "tool_result" ? x.item.content.length : x.item.kind === "assistant" ? x.item.text.length : 0), 0),
    });
    i = end;
  }
  return out;
}

export interface StashResult {
  folded: number;
  refolded: number;
  seq?: number;
}

// Only call at a compaction point: rewriting mid-turn would split a tool call from its result.
export function applyStashes(db: Database, runId: string): StashResult {
  const h = chainHistory(db, runId);
  const rows = liveRows(db, runId);
  const requests = foldRequests(db, runId);
  const byCall = new Map<string, number>();
  for (const r of db
    .query("SELECT tool_call_id AS id, MIN(seq) AS seq FROM proj_transcript WHERE run_id = ? AND tool_call_id IS NOT NULL GROUP BY tool_call_id")
    .all(runId) as { id: string; seq: number }[]) {
    byCall.set(r.id, r.seq);
  }
  const byBlob = new Map<string, number>();
  const originOf = (r: LiveRow): number | undefined => {
    if (r.item.kind === "tool_result") return byCall.get(r.item.toolCallId);
    if (r.item.kind !== "assistant") return undefined;
    if (!byBlob.has(r.blobRef)) {
      const row = db.query("SELECT MIN(seq) AS seq FROM proj_transcript WHERE run_id = ? AND blob_ref = ?").get(runId, r.blobRef) as { seq: number | null };
      if (row.seq !== null) byBlob.set(r.blobRef, row.seq);
    }
    return byBlob.get(r.blobRef);
  };
  const gs = groups(rows, originOf);
  const protectedFrom = gs.length > 0 ? gs[gs.length - 1]!.start : rows.length;
  const replace = new Map<number, TranscriptEntry | null>();
  const calls = new Map<string, { name: string; args: unknown }>();
  for (const r of rows) if (r.item.kind === "assistant") for (const c of r.item.toolCalls) calls.set(c.id, { name: c.name, args: c.args });
  let folded = 0;
  for (const req of requests) {
    if (req.target.kind === "o") {
      const want = req.target.seq - h.offset + 1;
      const i = rows.findIndex((r) => r.item.kind === "tool_result" && byCall.get(r.item.toolCallId) === want);
      const r = rows[i];
      if (!r || i >= protectedFrom || replace.has(i) || r.item.kind !== "tool_result" || r.item.content.startsWith(STASH_MARK)) continue;
      const content = `${STASH_MARK}output ${req.handle}${req.label ? `: ${req.label}` : ""}. context_expand("${req.handle}") shows it verbatim.]`;
      replace.set(i, { source: "harness", item: { kind: "tool_result", toolCallId: r.item.toolCallId, ok: r.item.ok, content } });
      folded++;
      continue;
    }
    const range = spanRange(h, req.target);
    if (range === null) continue;
    const hit = gs.filter((g) => g.start < protectedFrom && g.origins.some((o) => o + h.offset >= range.from && o + h.offset <= range.to) && !replace.has(g.start));
    for (let k = 0; k < hit.length; ) {
      let j = k;
      while (j + 1 < hit.length && hit[j + 1]!.start === hit[j]!.end + 1) j++;
      const run = hit.slice(k, j + 1);
      const tools = run.flatMap((g) => g.tools);
      const chars = run.reduce((a, g) => a + g.chars, 0);
      const span = `s${range.from}-${range.to}`;
      const name = req.target.kind === "s" ? span : `${req.handle} (${span})`;
      const text = `${STASH_MARK}${name}${req.label ? `: ${req.label}` : ""}; ${tools.length} tool calls${tools.length > 0 ? ` (${[...new Set(tools)].join(", ")})` : ""}, ~${approxTokens(chars)} tokens. context_expand("${span}") shows it verbatim.]`;
      replace.set(run[0]!.start, { source: "harness", item: { kind: "note", text } });
      for (let x = run[0]!.start + 1; x <= run[run.length - 1]!.end; x++) replace.set(x, null);
      folded++;
      k = j + 1;
    }
  }
  let refolded = 0;
  rows.forEach((r, i) => {
    if (i >= protectedFrom || replace.has(i) || r.item.kind !== "tool_result" || r.item.content.startsWith(STASH_MARK)) return;
    const call = calls.get(r.item.toolCallId);
    if (!call || !EXPAND_TOOLS.has(call.name)) return;
    const args = (call.args ?? {}) as Record<string, unknown>;
    const what = typeof args["handle"] === "string" ? args["handle"] : typeof args["seq"] === "number" ? `#${args["seq"]}` : typeof args["path"] === "string" ? args["path"] : "";
    const content = `${STASH_MARK}expansion ${call.name} ${oneLine(cleanText(what))}; call it again to see it.]`;
    replace.set(i, { source: "harness", item: { kind: "tool_result", toolCallId: r.item.toolCallId, ok: r.item.ok, content } });
    refolded++;
  });
  if (replace.size === 0) return { folded: 0, refolded: 0 };
  const first = Math.min(...replace.keys());
  const entries: TranscriptEntry[] = [];
  for (let i = first; i < rows.length; i++) {
    const r = replace.get(i);
    if (r === null) continue;
    entries.push(r ?? { source: rows[i]!.source, item: rows[i]!.item });
  }
  const { event } = rewriteTranscript(db, runId, {
    kind: "fold",
    reason: `stashed ${folded} spans at the agent's request, refolded ${refolded} expansions`,
    supersedes: rows.slice(first).map((r) => ({ seq: r.seq, idx: r.idx })),
    entries,
  });
  return { folded, refolded, seq: event.seq };
}
