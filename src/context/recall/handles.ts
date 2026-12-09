import type { SqlDb as Database } from "../../core/sqlite.ts";
import { segment, type ChainHistory } from "../fold/chain.ts";
import { buildFoldCard, type FoldEvent } from "../fold/index-build.ts";
import { liveRows, type LiveRow } from "../mask.ts";
import { cleanText } from "./fts.ts";

export type OutputStatus = "live" | "masked" | "spilled" | "folded";

export interface OutputRecord {
  handle: string;
  seq: number;
  tool: string;
  label: string;
  chars: number;
  status: OutputStatus;
  event: FoldEvent;
}

export interface FoldRecord {
  handle: string;
  seqFrom: number;
  seqTo: number;
  label: string;
  chars: number;
  events: FoldEvent[];
}

const SPILL_MARK = "[output spilled: ";
export const STASH_MARK = "[stashed ";
const LABEL_MAX = 100;
const ARG_KEYS = ["path", "command", "cmd", "query", "pattern", "url", "from", "to", "handle"];

export const approxTokens = (chars: number): number => Math.ceil(chars / 4);

function parse(e: FoldEvent): Record<string, unknown> {
  try {
    const v = JSON.parse(e.payload) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export const oneLine = (s: string): string => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > LABEL_MAX ? `${flat.slice(0, LABEL_MAX - 1)}…` : flat;
};

export function callLabel(tool: string, args: Record<string, unknown>): string {
  for (const k of ARG_KEYS) {
    const v = args[k];
    if (typeof v === "string" && v.length > 0) return oneLine(cleanText(`${tool} ${v}`));
  }
  const first = Object.values(args).find((v): v is string => typeof v === "string" && v.length > 0);
  return oneLine(cleanText(first !== undefined ? `${tool} ${first}` : tool));
}

export function renderOutput(e: FoldEvent): string {
  const p = parse(e);
  const parts: string[] = [];
  const add = (key: string, v: unknown): void => {
    if (v === undefined) return;
    if (typeof v === "string" && (v.includes("\n") || v.length > 120)) parts.push(`--- ${key} ---\n${v}`);
    else parts.push(`${key}: ${typeof v === "string" ? v : JSON.stringify(v)}`);
  };
  const out = p["output"];
  if (typeof out === "object" && out !== null && !Array.isArray(out)) {
    for (const [k, v] of Object.entries(out)) add(k, v);
  } else add("output", out);
  add("error", p["error"]);
  add("reason", p["reason"]);
  return cleanText(parts.join("\n"));
}

function liveStatus(db: Database, runId: string, offset: number, rows: readonly LiveRow[]): Map<number, OutputStatus> {
  const origins = new Map<string, number>();
  for (const r of db
    .query("SELECT tool_call_id AS id, MIN(seq) AS seq FROM proj_transcript WHERE run_id = ? AND item_kind = 'tool_result' AND tool_call_id IS NOT NULL GROUP BY tool_call_id")
    .all(runId) as { id: string; seq: number }[]) {
    origins.set(r.id, r.seq);
  }
  const status = new Map<number, OutputStatus>();
  for (const r of rows) {
    if (r.item.kind !== "tool_result") continue;
    const origin = origins.get(r.item.toolCallId);
    if (origin === undefined) continue;
    const s: OutputStatus = r.item.content.startsWith(STASH_MARK) ? "folded" : r.item.masked ? "masked" : r.item.content.includes(SPILL_MARK) ? "spilled" : "live";
    status.set(offset + origin - 1, s);
  }
  return status;
}

export function outputRecords(db: Database, runId: string, h: ChainHistory, rows: readonly LiveRow[] = liveRows(db, runId)): OutputRecord[] {
  const proposals = new Map<number, { tool: string; args: Record<string, unknown> }>();
  const status = liveStatus(db, runId, h.offset, rows);
  const out: OutputRecord[] = [];
  for (const e of h.events) {
    const p = parse(e);
    if (e.kind === "tool.proposed") {
      const args = p["args"];
      proposals.set(e.id, { tool: typeof p["tool"] === "string" ? p["tool"] : "?", args: typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {} });
      continue;
    }
    if (e.kind !== "tool.result") continue;
    const prop = typeof p["proposalId"] === "number" ? proposals.get(p["proposalId"]) : undefined;
    const tool = typeof p["tool"] === "string" ? p["tool"] : (prop?.tool ?? "?");
    out.push({
      handle: `o${e.seq}`,
      seq: e.seq,
      tool,
      label: callLabel(tool, prop?.args ?? {}),
      chars: renderOutput(e).length,
      status: status.get(e.seq) ?? "folded",
      event: e,
    });
  }
  return out;
}

function foldLabel(events: readonly FoldEvent[]): string {
  const card = buildFoldCard(events);
  const n = (k: string): number => card.entries.filter((x) => x.kind === k).length;
  const counts = [
    [n("read"), "reads"],
    [n("edit"), "edits"],
    [n("cmd"), "cmds"],
    [n("error"), "errors"],
  ]
    .filter(([c]) => (c as number) > 0)
    .map(([c, w]) => `${c} ${w}`)
    .join(", ");
  const step = card.step !== null ? `"${card.step}" ` : "";
  return oneLine(cleanText(`${step}${counts.length > 0 ? counts : "no tool actions"}`));
}

export function foldRecords(h: ChainHistory): FoldRecord[] {
  return segment(h.events).map((events, i) => {
    const seqs = events.map((e) => e.seq);
    return {
      handle: `f${i + 1}`,
      seqFrom: Math.min(...seqs),
      seqTo: Math.max(...seqs),
      label: foldLabel(events),
      chars: events.filter((e) => e.kind === "tool.result").reduce((a, e) => a + renderOutput(e).length, 0),
      events,
    };
  });
}

export function renderFoldVerbatim(f: FoldRecord, outputs: ReadonlyMap<number, OutputRecord>): string {
  return f.events
    .filter((e) => e.kind === "tool.result")
    .map((e) => {
      const o = outputs.get(e.seq);
      return `#${e.seq} ${o?.label ?? "?"}\n${renderOutput(e)}`;
    })
    .join("\n\n");
}
