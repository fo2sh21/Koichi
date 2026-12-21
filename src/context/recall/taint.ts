import type { SqlDb } from "../../core/sqlite.ts";
import { parseCommand } from "../../tools/run_cmd/parse.ts";
import { exeBaseOf } from "../../tools/run_cmd/table.ts";
import { isVercelExe } from "../../tools/run_cmd/vercel.ts";
import { chainHistory, type ChainHistory } from "../fold/chain.ts";
import { historyFind, type HistoryFilter } from "../fold/history.ts";
import type { FoldEvent } from "../fold/index-build.ts";
import { searchOutputs } from "./fts.ts";
import { foldRecords, outputRecords } from "./handles.ts";
import { parseHandle, spanResultTaint } from "./stash-requests.ts";

export type TaintLookup = (tool: string, args: unknown) => boolean;

const STATIC_TAINT_TOOLS = new Set(["web_fetch", "gh"]);

export function defaultTaintLookup(tool: string, args: unknown): boolean {
  if (STATIC_TAINT_TOOLS.has(tool)) return true;
  if (tool !== "run_cmd" || typeof args !== "object" || args === null) return false;
  const command = (args as Record<string, unknown>)["command"];
  if (typeof command !== "string" || command.length === 0) return false;
  const parsed = parseCommand(command);
  return parsed.ok && parsed.chain.stages.some((s) => isVercelExe(exeBaseOf(s.argv[0] ?? "")));
}

function parse(payload: string): Record<string, unknown> {
  try {
    const v = JSON.parse(payload) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function refusalForTaint(tool: string): Error {
  return new Error(`${tool} output is external and cannot be read inside run_script; call ${tool} directly`);
}

export function firstTaintedEvent(
  allEvents: readonly FoldEvent[],
  targets: readonly FoldEvent[],
  lookup: TaintLookup = defaultTaintLookup,
): string | null {
  if (targets.length === 0) return null;
  let proposals: Map<number, { tool: string; args: unknown }> | undefined;
  for (const e of targets) {
    if (e.kind !== "tool.result") continue;
    const p = parse(e.payload);
    const propId = p["proposalId"];
    let prop: { tool: string; args: unknown } | undefined;
    if (typeof propId === "number") {
      if (!proposals) {
        proposals = new Map();
        for (const ev of allEvents) {
          if (ev.kind !== "tool.proposed") continue;
          const pp = parse(ev.payload);
          proposals.set(ev.id, { tool: typeof pp["tool"] === "string" ? pp["tool"] : "?", args: pp["args"] });
        }
      }
      prop = proposals.get(propId);
    }
    const tool = typeof p["tool"] === "string" ? p["tool"] : prop?.tool;
    if (tool !== undefined && lookup(tool, prop?.args ?? p["args"])) return tool;
  }
  return null;
}

export function firstTaintedSeq(
  allEvents: readonly FoldEvent[],
  seqs: readonly number[],
  lookup: TaintLookup = defaultTaintLookup,
): string | null {
  if (seqs.length === 0) return null;
  const wanted = new Set(seqs);
  const targets = allEvents.filter((e) => wanted.has(e.seq));
  return firstTaintedEvent(allEvents, targets, lookup);
}

export function contextExpandTaint(
  db: SqlDb,
  runId: string,
  h: ChainHistory,
  handle: string,
  lookup: TaintLookup = defaultTaintLookup,
): string | null {
  const target = parseHandle(handle);
  if (target === null) return null;
  if (target.kind === "o") {
    const o = outputRecords(db, runId, h).find((x) => x.seq === target.seq);
    return o ? firstTaintedEvent(h.events, [o.event], lookup) : null;
  }
  if (target.kind === "f") {
    const picked = foldRecords(h).slice(target.from - 1, target.to);
    if (target.from < 1 || picked.length === 0) return null;
    const evs = picked.flatMap((f) => f.events);
    return firstTaintedEvent(h.events, evs, lookup);
  }
  const span = spanResultTaint(db, h, target.from, target.to);
  const hit = firstTaintedEvent(h.events, span.events, lookup);
  return hit ?? (span.hasExternalItem ? "external" : null);
}

export function recalledTaint(
  db: SqlDb,
  runId: string,
  toolName: string,
  args: unknown,
  lookup: TaintLookup = defaultTaintLookup,
): string | null {
  if (toolName !== "history_expand" && toolName !== "history_find" && toolName !== "context_expand") return null;
  if (typeof args !== "object" || args === null) return null;
  const a = args as Record<string, unknown>;
  const h = chainHistory(db, runId);
  if (toolName === "history_expand") {
    return typeof a["seq"] === "number" ? firstTaintedSeq(h.events, [a["seq"]], lookup) : null;
  }
  if (toolName === "context_expand") {
    return typeof a["handle"] === "string" ? contextExpandTaint(db, runId, h, a["handle"], lookup) : null;
  }
  const limit = typeof a["limit"] === "number" ? a["limit"] : 20;
  const filter: HistoryFilter = {
    ...(typeof a["kind"] === "string" ? { kind: a["kind"] as HistoryFilter["kind"] } : {}),
    ...(typeof a["path"] === "string" ? { path: a["path"] } : {}),
    ...(typeof a["text"] === "string" ? { text: a["text"] } : {}),
    ...(typeof a["seqFrom"] === "number" ? { seqFrom: a["seqFrom"] } : {}),
    ...(typeof a["seqTo"] === "number" ? { seqTo: a["seqTo"] } : {}),
  };
  const found = historyFind(h.entries, filter, limit);
  const seqs = found.map((e) => e.seq);
  if (filter.text !== undefined) {
    const kindSeqs = filter.kind === undefined ? null : new Set(h.entries.filter((e) => e.kind === filter.kind).map((e) => e.seq));
    const inRange = h.events.filter(
      (e) =>
        (filter.seqFrom === undefined || e.seq >= filter.seqFrom) &&
        (filter.seqTo === undefined || e.seq <= filter.seqTo) &&
        (kindSeqs === null || kindSeqs.has(e.seq)),
    );
    for (const hit of searchOutputs(db, inRange, filter.text, limit)) seqs.push(hit.seq);
  }
  return firstTaintedSeq(h.events, seqs, lookup);
}
