import { projectedTranscript } from "../core/projections.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import type { LogEvent } from "../core/event-log.ts";
import {
  loadTranscriptItem,
  rewriteTranscript,
  type MaskedOutput,
  type TranscriptEntry,
  type TranscriptItem,
  type TranscriptRef,
  type TranscriptSource,
} from "../core/transcript.ts";
import { reportFacts } from "./fold/report-facts.ts";
import { FOLD_MARKER_RE, fullOutputResolver, type FullOutput } from "./fold/full-output.ts";
import { SPILL_BANNER_PREFIX } from "./spill.ts";

export interface LiveRow {
  seq: number;
  idx: number;
  source: TranscriptSource;
  blobRef: string;
  item: TranscriptItem;
}

export interface MaskOptions {
  keepTurns: number;
  minChars: number;
}

export interface MaskPlan {
  supersedes: TranscriptRef[];
  entries: TranscriptEntry[];
  masked: number;
  savedChars: number;
}

export function maskStub(m: MaskedOutput, ok: boolean, facts?: readonly string[]): string {
  const base = `Output of ${m.tool} hidden to save context (${m.chars} characters, ${ok ? "succeeded" : "failed"}). Run the call again if you need it.`;
  if (!facts || facts.length === 0) return base;
  return `${base} Values printed once: ${facts.join(", ")}.`;
}

function cmdOutput(content: string): string {
  try {
    const v = JSON.parse(content) as unknown;
    if (typeof v === "object" && v !== null) {
      const r = v as Record<string, unknown>;
      if (typeof r["output"] === "string") return r["output"];
      if (typeof r["error"] === "string") return r["error"];
    }
  } catch {}
  return content;
}

function stubFor(tool: string, toolCallId: string, content: string, info: MaskedOutput, ok: boolean, fullOutput: FullOutput | undefined, hints: string): string {
  if (tool !== "run_cmd") return maskStub(info, ok);
  if (fullOutput && (content.includes(SPILL_BANNER_PREFIX) || FOLD_MARKER_RE.test(content))) {
    const full = fullOutput(toolCallId);
    if (typeof full === "string") return maskStub(info, ok, reportFacts(full, 8, hints));
  }
  const facts = reportFacts(cmdOutput(content), 8, hints);
  return maskStub(info, ok, facts);
}

export function planMask(rows: readonly LiveRow[], o: MaskOptions, fullOutput?: FullOutput): MaskPlan | null {
  const parts: string[] = [];
  for (const r of rows) {
    if (r.item.kind === "user_text") parts.push(r.item.text);
    else if (r.item.kind === "assistant") {
      parts.push(r.item.text);
      for (const c of r.item.toolCalls) parts.push(JSON.stringify(c.args));
    }
  }
  const hints = parts.join("\n");
  const assistants = rows.filter((r) => r.item.kind === "assistant");
  const kept = o.keepTurns > 0 ? assistants.slice(-o.keepTurns) : [];
  const keptIds = new Set<string>();
  for (const a of kept) {
    if (a.item.kind === "assistant") for (const c of a.item.toolCalls) keptIds.add(c.id);
  }
  const calls = new Map<string, { name: string; args: unknown }>();
  for (const r of rows) {
    if (r.item.kind !== "assistant") continue;
    for (const c of r.item.toolCalls) if (!calls.has(c.id)) calls.set(c.id, { name: c.name, args: c.args });
  }
  const targets = rows.map((r) => {
    if (r.item.kind !== "tool_result") return false;
    if (r.source !== "tool" && r.source !== "external") return false;
    if (r.item.synthetic) return false;
    if (r.item.masked) return false;
    if (keptIds.has(r.item.toolCallId)) return false;
    if (r.item.content.length < o.minChars) return false;
    const call = calls.get(r.item.toolCallId);
    if (!call) return false;
    const info: MaskedOutput = { tool: call.name, args: call.args, chars: r.item.content.length, blobRef: r.blobRef };
    const stub = stubFor(call.name, r.item.toolCallId, r.item.content, info, r.item.ok, fullOutput, hints);
    return stub.length < r.item.content.length;
  });
  const first = targets.indexOf(true);
  if (first < 0) return null;
  const entries: TranscriptEntry[] = [];
  let masked = 0;
  let savedChars = 0;
  for (let i = first; i < rows.length; i++) {
    const r = rows[i]!;
    if (targets[i] === true && r.item.kind === "tool_result") {
      const call = calls.get(r.item.toolCallId)!;
      const info: MaskedOutput = { tool: call.name, args: call.args, chars: r.item.content.length, blobRef: r.blobRef };
      const content = stubFor(call.name, r.item.toolCallId, r.item.content, info, r.item.ok, fullOutput, hints);
      savedChars += r.item.content.length - content.length;
      masked++;
      entries.push({ source: "harness", item: { kind: "tool_result", toolCallId: r.item.toolCallId, ok: r.item.ok, content, masked: info } });
    } else {
      entries.push({ source: r.source, item: r.item });
    }
  }
  return { supersedes: rows.slice(first).map((r) => ({ seq: r.seq, idx: r.idx })), entries, masked, savedChars };
}

export function liveRows(db: Database, runId: string): LiveRow[] {
  return projectedTranscript(db, runId)
    .filter((r) => r.superseded_by === null)
    .map((r) => ({ seq: r.seq, idx: r.idx, source: r.source as TranscriptSource, blobRef: r.blob_ref, item: loadTranscriptItem(db, r.blob_ref) }));
}

export function maskTranscript(db: Database, runId: string, o: MaskOptions): { event: LogEvent; plan: MaskPlan } | null {
  const plan = planMask(liveRows(db, runId), o, fullOutputResolver(db, runId));
  if (!plan) return null;
  const { event } = rewriteTranscript(db, runId, {
    kind: "mask",
    reason: `masked ${plan.masked} tool outputs older than ${o.keepTurns} turns`,
    supersedes: plan.supersedes,
    entries: plan.entries,
  });
  return { event, plan };
}
