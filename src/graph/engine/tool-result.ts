import { storeDbBlob } from "../../core/db-blobs.ts";
import { appendEvent, scrubSecrets } from "../../core/event-log.ts";
import {
  encodeTranscriptItem,
  ingestTranscriptItems,
  scrubTranscriptItem,
  type TranscriptItem,
  type TranscriptSource,
} from "../../core/transcript.ts";
import { GOVERNOR_DEFAULTS, governingWindow } from "../../context/governor.ts";
import { BYTES_PER_TOKEN } from "../../context/measure.ts";
import { escapeMarkers } from "../../context/markers.ts";
import { SPILL_THRESHOLD, spill } from "../../context/spill.ts";
import { capToolCallId } from "../../providers/parse-tools.ts";
import type { ToolDef } from "../../tools/contracts.ts";
import type { RunContext } from "./run-context.ts";

export const DEFAULT_OUTPUT_BUDGET = SPILL_THRESHOLD;
const MAX_VERBATIM_TOOL_CALL_ID_LENGTH = 512;

export function resolveOutputBudget(rc: RunContext): number {
  const configured = rc.opts.toolsOutputBudget;
  const base =
    typeof configured === "number" && Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_OUTPUT_BUDGET;
  const w = rc.opts.profile?.governor ? governingWindow(rc.opts.profile.governor) : undefined;
  if (typeof w !== "number" || !Number.isFinite(w) || w <= 0) return base;
  const soon = rc.opts.profile?.governor?.soonFraction ?? GOVERNOR_DEFAULTS.soonFraction;
  return Math.min(base, Math.max(DEFAULT_OUTPUT_BUDGET, Math.floor(w * 4 * 0.1)), Math.floor(w * soon * BYTES_PER_TOKEN * 0.9));
}

function encodedItemBytes(toolCallId: string, ok: boolean, text: string): number {
  return Buffer.byteLength(encodeTranscriptItem({ kind: "tool_result", toolCallId, ok, content: text }), "utf8");
}

function fitEncodedBudget(text: string, toolCallId: string, ok: boolean, budget: number): string {
  if (encodedItemBytes(toolCallId, ok, text) <= budget) return text;
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (encodedItemBytes(toolCallId, ok, text.slice(0, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  if (lo > 0) {
    const code = text.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) lo--;
  }
  return text.slice(0, lo);
}

function latestToolResultHandle(rc: RunContext): { handle: string | undefined; tool: string | undefined } {
  const row = rc.db.query("SELECT seq, kind, payload FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT 1").get(rc.runId) as
    | { seq?: unknown; kind?: unknown; payload?: unknown }
    | null
    | undefined;
  if (!row || row.kind !== "tool.result") return { handle: undefined, tool: undefined };
  let tool: string | undefined;
  if (typeof row.payload === "string") {
    try {
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      if (typeof payload["tool"] === "string") tool = payload["tool"];
    } catch {}
  }
  return { handle: typeof row.seq === "number" ? `o${row.seq}` : undefined, tool };
}

function compactSpillStub(chars: number, handle: string | undefined): string {
  return handle
    ? `[output spilled: ${chars} chars; context_expand("${handle}") shows it]`
    : `[output spilled: ${chars} chars; context_expand can recall it]`;
}

function tightSpillStub(chars: number, handle: string | undefined, toolCallId: string, ok: boolean, budget: number): string {
  const full = compactSpillStub(chars, handle);
  if (encodedItemBytes(toolCallId, ok, full) <= budget) return full;
  return handle ? `spilled:${handle}` : "spilled";
}

/** Call inside the transaction that logs the tool.result, so the result and its transcript item commit together. */
export function appendToolResult(
  rc: RunContext,
  rawToolCallId: string,
  ok: boolean,
  content: unknown,
  source: TranscriptSource = "tool",
  fold?: ToolDef["fold"],
): TranscriptItem[] {
  const budget = resolveOutputBudget(rc);
  // A small overrun is better than an unpaired result, but a huge id from an old log must not grow the window without limit.
  const toolCallId =
    rawToolCallId.length > MAX_VERBATIM_TOOL_CALL_ID_LENGTH && encodedItemBytes(rawToolCallId, ok, "") > budget
      ? capToolCallId(rawToolCallId)
      : rawToolCallId;
  let text = typeof content === "string" ? content : JSON.stringify(content ?? null);
  let keepOverflow = false;
  if (encodedItemBytes(toolCallId, ok, text) > budget) {
    if (fold) {
      const scrubbed = scrubSecrets(content ?? null, new WeakSet<object>()) as unknown;
      let folded: unknown = scrubbed;
      try {
        folded = fold(scrubbed, budget) ?? scrubbed;
      } catch {
        folded = scrubbed;
      }
      text = typeof folded === "string" ? folded : JSON.stringify(folded ?? null);
    }
    if (encodedItemBytes(toolCallId, ok, text) > budget) {
      const scrubbed = scrubTranscriptItem({ kind: "tool_result", toolCallId, ok, content: text }).item;
      if (scrubbed.kind === "tool_result") {
        const { handle, tool } = latestToolResultHandle(rc);
        const keep =
          tool === "edit_file" || tool === "write_file" || tool === "hashline_edit" ? ["newProblems"] : undefined;
        const fits = (t: string): boolean => encodedItemBytes(toolCallId, ok, escapeMarkers(t)) <= budget;
        text = spill(scrubbed.content, storeDbBlob(rc.db, scrubbed.content), {
          fits,
          ...(handle && rc.opts.registry?.tools.has("context_expand") ? { handle } : {}),
          ...(keep ? { keep } : {}),
        });
        if (!fits(text)) {
          const stub = tightSpillStub(scrubbed.content.length, handle, toolCallId, ok, budget);
          if (encodedItemBytes(toolCallId, ok, stub) > budget) {
            text = stub;
            keepOverflow = true;
          } else {
            text = `${stub}\n${scrubbed.content.slice(0, budget)}`;
          }
        }
      }
    }
    if (!keepOverflow) text = fitEncodedBudget(escapeMarkers(text), toolCallId, ok, budget);
  }
  const stored = ingestTranscriptItems(rc.db, [{ source, item: { kind: "tool_result", toolCallId, ok, content: text } }]);
  appendEvent(rc.db, rc.runId, "transcript.append", { items: stored.meta }, { actor: "kernel" });
  return stored.items;
}
