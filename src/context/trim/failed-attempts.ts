import type { SqlDb as Database } from "../../core/sqlite.ts";
import { rewriteTranscript, type TranscriptEntry } from "../../core/transcript.ts";
import { chainHistory } from "../fold/chain.ts";
import { cmdFacts } from "../fold/cmd-facts.ts";
import type { FoldEvent } from "../fold/index-build.ts";
import { liveRows, type LiveRow } from "../mask.ts";
import { STASH_MARK } from "../recall/handles.ts";
import { transcriptIndex } from "../recall/transcript-index.ts";
import { groupStarts, parsePayload, strVal } from "./rows.ts";
import { normalizeStalePath, STALE_READ_MARK } from "./stale-reads.ts";

export const CLEAN_MARK = "[Failed attempt cleaned: ";

export interface FailedAttemptInfo {
  seq: number;
  tool: string;
  ok: boolean;
  path?: string;
  command?: string;
  exitCode?: number | null;
  errorLine?: string;
}

export interface FailedAttemptStub {
  index: number;
  callId: string;
  failSeq: number;
  fixSeq: number;
  note: string;
}

export interface FailedAttemptCollapse {
  start: number;
  end: number;
  text: string;
}

export interface FailedAttemptPlan {
  stubs: FailedAttemptStub[];
  collapses: FailedAttemptCollapse[];
}

const EDIT_TOOLS = new Set(["edit_file", "write_file", "hashline_edit"]);

function outputText(out: Record<string, unknown>): string {
  const direct = strVal(out["output"]);
  if (direct !== undefined) return direct;
  return [out["stdout"], out["stderr"]].filter((v): v is string => typeof v === "string").join("\n");
}

function firstLine(s: string): string {
  return (s.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "").trim().slice(0, 200);
}

function errorLineForEdit(p: Record<string, unknown>, out: Record<string, unknown>): string {
  const err = p["error"];
  if (typeof err === "string" && err.trim() !== "") return firstLine(err);
  return firstLine(outputText(out));
}

function errorLineForCmd(p: Record<string, unknown>, out: Record<string, unknown>): string {
  const err = p["error"];
  if (typeof err === "string" && err.trim() !== "") return firstLine(err);
  const text = outputText(out);
  return cmdFacts(text, true).firstError ?? firstLine(text);
}

export function failedAttemptsFromEvents(events: readonly FoldEvent[]): FailedAttemptInfo[] {
  const proposals = new Map<number, { tool: string; args: Record<string, unknown> }>();
  const out: FailedAttemptInfo[] = [];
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
      const rawOut = typeof p["output"] === "object" && p["output"] !== null ? (p["output"] as Record<string, unknown>) : {};
      if (EDIT_TOOLS.has(tool)) {
        const rawPath = strVal(rawOut["path"]) ?? strVal(args["path"]);
        if (rawPath === undefined) continue;
        const failed = p["error"] !== undefined || p["ok"] === false;
        const info: FailedAttemptInfo = { seq: e.seq, tool, ok: !failed, path: normalizeStalePath(rawPath) };
        if (failed) info.errorLine = errorLineForEdit(p, rawOut);
        out.push(info);
      } else if (tool === "run_cmd") {
        const command = strVal(args["command"]) ?? strVal(args["cmd"]);
        if (command === undefined) continue;
        const exitCode = typeof rawOut["exitCode"] === "number" ? rawOut["exitCode"] : null;
        const failed = p["error"] !== undefined || p["ok"] === false || (exitCode !== null && exitCode !== 0);
        const info: FailedAttemptInfo = { seq: e.seq, tool, ok: !failed, command, exitCode };
        if (failed) info.errorLine = errorLineForCmd(p, rawOut);
        out.push(info);
      }
    }
  }
  out.sort((a, b) => a.seq - b.seq);
  return out;
}

function groupSize(rows: readonly LiveRow[], start: number, end: number): number {
  let size = 0;
  for (let i = start; i <= end; i++) {
    const item = rows[i]!.item;
    if (item.kind === "assistant") {
      size += item.text.length;
      for (const b of item.reasoning) size += b.text.length;
      for (const c of item.toolCalls) size += JSON.stringify(c.args).length;
    } else if (item.kind === "tool_result") {
      size += item.content.length;
    }
  }
  return size;
}

export function planFailedAttempts(
  rows: readonly LiveRow[],
  all: readonly FailedAttemptInfo[],
  resultSeqByCall: ReadonlyMap<string, number>,
  opts: { expandTool: boolean },
): FailedAttemptPlan {
  const groups = groupStarts(rows);
  const protectedFrom = groups.length > 0 ? groups[groups.length - 1]!.start : rows.length;
  const bySeq = new Map<number, FailedAttemptInfo>();
  for (const r of all) if (!bySeq.has(r.seq)) bySeq.set(r.seq, r);
  const laterEdits = new Map<string, FailedAttemptInfo[]>();
  const laterCmds = new Map<string, FailedAttemptInfo[]>();
  for (const r of all) {
    if (r.ok && r.path !== undefined) {
      const list = laterEdits.get(r.path);
      if (list) list.push(r);
      else laterEdits.set(r.path, [r]);
    }
    if (r.ok && r.tool === "run_cmd" && r.command !== undefined && r.exitCode === 0) {
      const list = laterCmds.get(r.command);
      if (list) list.push(r);
      else laterCmds.set(r.command, [r]);
    }
  }
  const notes: FailedAttemptStub[] = [];
  for (let i = 0; i < rows.length; i++) {
    if (i >= protectedFrom) break;
    const r = rows[i]!;
    if (r.item.kind !== "tool_result") continue;
    if (r.item.synthetic || r.item.masked) continue;
    if (r.item.content.startsWith(STASH_MARK) || r.item.content.startsWith(STALE_READ_MARK) || r.item.content.startsWith(CLEAN_MARK)) continue;
    const failSeq = resultSeqByCall.get(r.item.toolCallId);
    if (failSeq === undefined) continue;
    const self = bySeq.get(failSeq);
    if (!self || self.ok) continue;
    let fix: FailedAttemptInfo | undefined;
    let target: string;
    let exitSuffix = "";
    if (self.path !== undefined) {
      const candidates = laterEdits.get(self.path);
      if (candidates) for (const c of candidates) {
        if (c.seq > failSeq) {
          fix = c;
          break;
        }
      }
      target = self.path;
    } else if (self.tool === "run_cmd" && self.command !== undefined) {
      const candidates = laterCmds.get(self.command);
      if (candidates) for (const c of candidates) {
        if (c.seq > failSeq) {
          fix = c;
          break;
        }
      }
      target = self.command;
      if (typeof self.exitCode === "number") exitSuffix = ` (exit ${self.exitCode})`;
    } else {
      continue;
    }
    if (!fix) continue;
    const tail = opts.expandTool ? ` history_expand(${failSeq}) shows it.]` : `]`;
    const note = `[Failed attempt cleaned: ${self.tool} ${target} failed${exitSuffix}: ${self.errorLine ?? ""}; fixed at #${fix.seq}.${tail}`;
    notes.push({ index: i, callId: r.item.toolCallId, failSeq, fixSeq: fix.seq, note });
  }
  const stubs = notes.filter((n) => {
    const r = rows[n.index]!;
    return r.item.kind === "tool_result" && n.note.length < r.item.content.length;
  });
  const noteByCall = new Map(notes.map((n) => [n.callId, n.note]));
  const collapses: FailedAttemptCollapse[] = [];
  for (const g of groups) {
    if (g.start >= protectedFrom) break;
    const head = rows[g.start]!.item;
    if (head.kind !== "assistant" || head.toolCalls.length === 0) continue;
    const groupNotes: string[] = [];
    let whole = true;
    for (const c of head.toolCalls) {
      const note = noteByCall.get(c.id);
      if (note === undefined) {
        whole = false;
        break;
      }
      groupNotes.push(note);
    }
    if (!whole) continue;
    const text = groupNotes.join(" ");
    if (text.length >= groupSize(rows, g.start, g.end)) continue;
    collapses.push({ start: g.start, end: g.end, text });
  }
  return { stubs, collapses };
}

export function applyFailedAttempts(db: Database, runId: string, opts: { expandTool: boolean }): number | undefined {
  const h = chainHistory(db, runId);
  const rows = liveRows(db, runId);
  const ix = transcriptIndex(db, h);
  const all = failedAttemptsFromEvents(h.events);
  const plan = planFailedAttempts(rows, all, ix.resultSeqByCall, opts);
  if (plan.stubs.length === 0 && plan.collapses.length === 0) return undefined;
  const replace = new Map<number, TranscriptEntry | null>();
  for (const c of plan.collapses) {
    replace.set(c.start, { source: "harness", item: { kind: "note", text: c.text } });
    for (let i = c.start + 1; i <= c.end; i++) replace.set(i, null);
  }
  const collapsed = new Set(plan.collapses.flatMap((c) => Array.from({ length: c.end - c.start + 1 }, (_, k) => c.start + k)));
  for (const s of plan.stubs) {
    if (collapsed.has(s.index)) continue;
    const r = rows[s.index]!;
    if (r.item.kind !== "tool_result") continue;
    replace.set(s.index, { source: "harness", item: { kind: "tool_result", toolCallId: r.item.toolCallId, ok: r.item.ok, content: s.note } });
  }
  const first = Math.min(...replace.keys());
  const entries: TranscriptEntry[] = [];
  for (let i = first; i < rows.length; i++) {
    const hit = replace.get(i);
    if (hit === null) continue;
    entries.push(hit ?? { source: rows[i]!.source, item: rows[i]!.item });
  }
  const cleaned = new Set<string>();
  for (const c of plan.collapses) {
    const head = rows[c.start]!.item;
    if (head.kind === "assistant") for (const t of head.toolCalls) cleaned.add(t.id);
  }
  for (const s of plan.stubs) cleaned.add(s.callId);
  const { event } = rewriteTranscript(db, runId, {
    kind: "failed_attempt",
    reason: `cleaned ${cleaned.size} failed attempts`,
    supersedes: rows.slice(first).map((r) => ({ seq: r.seq, idx: r.idx })),
    entries,
  });
  return event.seq;
}
