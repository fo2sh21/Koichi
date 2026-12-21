import { storeDbBlob } from "../../core/db-blobs.ts";
import { appendEvent, scrubSecrets } from "../../core/event-log.ts";
import {
  ingestTranscriptItems,
  scrubTranscriptItem,
  type TranscriptItem,
  type TranscriptSource,
} from "../../core/transcript.ts";
import { governingWindow } from "../../context/governor.ts";
import { escapeMarkers } from "../../context/markers.ts";
import { SPILL_THRESHOLD, spill } from "../../context/spill.ts";
import type { ToolDef } from "../../tools/contracts.ts";
import type { RunContext } from "./run-context.ts";

export const DEFAULT_OUTPUT_BUDGET = SPILL_THRESHOLD;

export function resolveOutputBudget(rc: RunContext): number {
  const configured = rc.opts.toolsOutputBudget;
  const base =
    typeof configured === "number" && Number.isInteger(configured) && configured > 0 ? configured : DEFAULT_OUTPUT_BUDGET;
  const w = rc.opts.profile?.governor ? governingWindow(rc.opts.profile.governor) : undefined;
  if (typeof w !== "number" || !Number.isFinite(w) || w <= 0) return base;
  return Math.min(base, Math.max(DEFAULT_OUTPUT_BUDGET, Math.floor(w * 4 * 0.1)));
}

/** Call inside the transaction that logs the tool.result, so the result and its transcript item commit together. */
export function appendToolResult(
  rc: RunContext,
  toolCallId: string,
  ok: boolean,
  content: unknown,
  source: TranscriptSource = "tool",
  fold?: ToolDef["fold"],
): TranscriptItem[] {
  let text = typeof content === "string" ? content : JSON.stringify(content ?? null);
  const budget = resolveOutputBudget(rc);
  if (text.length > budget) {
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
    if (text.length > budget) {
      const scrubbed = scrubTranscriptItem({ kind: "tool_result", toolCallId, ok, content: text }).item;
      if (scrubbed.kind === "tool_result") text = spill(scrubbed.content, storeDbBlob(rc.db, scrubbed.content));
    }
    text = escapeMarkers(text);
  }
  const stored = ingestTranscriptItems(rc.db, [{ source, item: { kind: "tool_result", toolCallId, ok, content: text } }]);
  appendEvent(rc.db, rc.runId, "transcript.append", { items: stored.meta }, { actor: "kernel" });
  return stored.items;
}
