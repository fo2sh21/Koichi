import { containsSecretValue } from "../core/state-dir.ts";
import { computeUnifiedHunks, splitDiffLines } from "../daemon/diff-unified.ts";

export const EDIT_DIFF_MAX_CHARS = 3000;

/** A hunk can show part of a multi-line secret that the log scrubber only recognises whole, so a file holding one gets no diff. */
export function editDiff(before: string, after: string): string | undefined {
  if (containsSecretValue(before) || containsSecretValue(after)) return undefined;
  const text = computeUnifiedHunks(splitDiffLines(before), splitDiffLines(after))
    .map((h) => [h.header, ...h.lines.map((l) => l.op + l.text)].join("\n"))
    .join("\n");
  if (text.length === 0) return undefined;
  if (text.length <= EDIT_DIFF_MAX_CHARS) return text;
  const marker = "[diff cut here; use read_file to see the rest]";
  const room = EDIT_DIFF_MAX_CHARS - marker.length - 1;
  const lineEnd = text.lastIndexOf("\n", room);
  const firstHeaderEnd = text.indexOf("\n");
  const end = lineEnd > firstHeaderEnd ? lineEnd : room;
  return `${text.slice(0, end)}\n${marker}`;
}
