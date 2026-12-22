import type { SqlDb as Database } from "../../core/sqlite.ts";
import { rewriteTranscript, type TranscriptEntry } from "../../core/transcript.ts";
import { chainHistory } from "../fold/chain.ts";
import { liveRows, type LiveRow } from "../mask.ts";
import { cleanText } from "./fts.ts";
import { approxTokens, oneLine, STASH_MARK } from "./handles.ts";
import { foldRequests, spanRange } from "./stash-requests.ts";
import { resultOrigin, rowResultOrigin, transcriptIndex } from "./transcript-index.ts";

const EXPAND_TOOLS = new Set(["context_expand", "history_expand", "context_file"]);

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

function callsByRow(rows: readonly LiveRow[]): Map<number, { name: string; args: unknown }> {
  const out = new Map<number, { name: string; args: unknown }>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    if (r.item.kind !== "assistant") continue;
    const calls = r.item.toolCalls;
    const unused = new Map<string, typeof calls>();
    for (const call of calls) {
      const list = unused.get(call.id);
      if (list) list.push(call);
      else unused.set(call.id, [call]);
    }
    let end = i;
    while (end + 1 < rows.length) {
      const next = rows[end + 1]!.item;
      if (next.kind !== "tool_result" || !unused.has(next.toolCallId)) break;
      const call = unused.get(next.toolCallId)!.shift();
      if (call) out.set(end + 1, { name: call.name, args: call.args });
      end++;
    }
    i = end;
  }
  return out;
}

const noteLabel = (label: string): string => label.replace(/\r?\n/g, " ").replaceAll("[", "(").replaceAll("]", ")");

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
  const ix = transcriptIndex(db, h);
  const originOf = (r: LiveRow): number | undefined =>
    r.item.kind === "tool_result"
      ? (rowResultOrigin(ix, r) ?? resultOrigin(ix, r.blobRef, r.item.toolCallId))
      : r.item.kind === "assistant"
        ? ix.originByBlob.get(r.blobRef)
        : undefined;
  const gs = groups(rows, originOf);
  const protectedFrom = gs.length > 0 ? gs[gs.length - 1]!.start : rows.length;
  const replace = new Map<number, TranscriptEntry | null>();
  const rowCalls = callsByRow(rows);
  let folded = 0;
  for (const req of requests) {
    if (req.target.kind === "o") {
      const want = req.target.seq;
      const i = rows.findIndex((r) => r.item.kind === "tool_result" && originOf(r) === want);
      const r = rows[i];
      if (!r || i >= protectedFrom || replace.has(i) || r.item.kind !== "tool_result" || r.item.content.startsWith(STASH_MARK)) continue;
      const label = req.label ? noteLabel(req.label) : "";
      const content = `${STASH_MARK}output ${req.handle}${label ? `: ${label}` : ""}. context_expand("${req.handle}") shows it verbatim.]`;
      replace.set(i, { source: "harness", item: { kind: "tool_result", toolCallId: r.item.toolCallId, ok: r.item.ok, content } });
      folded++;
      continue;
    }
    const range = req.span ?? spanRange(h, req.target);
    if (range === null) continue;
    const hit = gs.filter((g) => g.start < protectedFrom && g.origins.some((o) => o >= range.from && o <= range.to) && !replace.has(g.start));
    for (let k = 0; k < hit.length; ) {
      let j = k;
      while (j + 1 < hit.length && hit[j + 1]!.start === hit[j]!.end + 1) j++;
      const run = hit.slice(k, j + 1);
      const tools = run.flatMap((g) => g.tools);
      const chars = run.reduce((a, g) => a + g.chars, 0);
      const span = `s${range.from}-${range.to}`;
      const name = req.target.kind === "s" ? span : `${req.handle} (${span})`;
      const label = req.label ? noteLabel(req.label) : "";
      const text = `${STASH_MARK}${name}${label ? `: ${label}` : ""}; ${tools.length} tool calls${tools.length > 0 ? ` (${[...new Set(tools)].join(", ")})` : ""}, ~${approxTokens(chars)} tokens. context_expand("${span}") shows it verbatim.]`;
      replace.set(run[0]!.start, { source: "harness", item: { kind: "note", text } });
      for (let x = run[0]!.start + 1; x <= run[run.length - 1]!.end; x++) replace.set(x, null);
      folded++;
      k = j + 1;
    }
  }
  let refolded = 0;
  rows.forEach((r, i) => {
    if (i >= protectedFrom || replace.has(i) || r.item.kind !== "tool_result" || r.item.content.startsWith(STASH_MARK)) return;
    const call = rowCalls.get(i);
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
