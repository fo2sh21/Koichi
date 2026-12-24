import type { SqlDb as Database } from "../../core/sqlite.ts";
import { sha256Hex } from "../../core/state-dir.ts";
import { encodeTranscriptItem, type TranscriptItem } from "../../core/transcript.ts";
import type { PromptPart } from "./types.ts";

export const NO_HUMAN_PARTS: readonly PromptPart[] = [{ text: "", origin: "agent" }];

/**
 * Matches run-level `promptParts` against one raw prompt by in-order substring
 * position (steers join with one newline, other parts with two).
 * Returns the parts when every non-blank part matches in order; a sentinel
 * meaning "no human text" when any non-blank agent part appears out of order
 * or without the rest; otherwise `undefined` (unrelated prompt).
 */
export function promptPartsFor(
  prompt: string,
  parts: readonly PromptPart[] | undefined,
): readonly PromptPart[] | undefined {
  if (!parts || parts.length === 0) return undefined;
  let pos = 0;
  let nonBlank = 0;
  let allMatch = true;
  for (const p of parts) {
    if (p.text.trim() === "") continue;
    nonBlank++;
    const at = prompt.indexOf(p.text, pos);
    if (at === -1) {
      allMatch = false;
      break;
    }
    pos = at + p.text.length;
  }
  if (nonBlank === 0) return undefined;
  if (allMatch) return parts;
  if (parts.some((p) => p.origin === "agent" && p.text.trim() !== "" && prompt.includes(p.text))) {
    return NO_HUMAN_PARTS;
  }
  return undefined;
}

/**
 * Checks whether a scrubbed `user_text` item was already stored in `runId`
 * after its `session.handover` event (superseded rows count).
 */
export function hasDeliveredUserText(
  db: Database,
  runId: string,
  item: TranscriptItem & { kind: "user_text" },
  transcript?: readonly TranscriptItem[],
): boolean {
  const handover = db
    .query("SELECT seq FROM events WHERE run_id = ? AND kind = 'session.handover' ORDER BY seq LIMIT 1")
    .get(runId) as { seq: number } | null;
  if (!handover && transcript?.some((i) => i.kind === "user_text" && i.text === item.text)) return true;
  const blobRef = sha256Hex(Buffer.from(encodeTranscriptItem(item), "utf8"));
  return (
    db
      .query("SELECT 1 AS one FROM proj_transcript WHERE run_id = ? AND item_kind = 'user_text' AND blob_ref = ? AND seq > ? LIMIT 1")
      .get(runId, blobRef, handover?.seq ?? -1) !== null
  );
}
