import { scrubText } from "../project-items.ts";

const MAX = 1_048_576;
const LIST_BYTES = 2 * 1024 * 1024;
const LEFT_OUT = "Not shown: the list is too long to send at once. Answer other calls first and this one appears in full.";

/** Keeps one list inside the wire's line limit. Never drops text without saying so. */
export function detailBudget(): (detail: string) => string {
  let left = LIST_BYTES;
  return (detail) => {
    const bytes = Buffer.byteLength(JSON.stringify(detail));
    if (bytes > left) return LEFT_OUT;
    left -= bytes;
    return detail;
  };
}

/** Every argument of a held call as text, the command first. Says so when it had to cut. */
export function heldDetail(args: unknown): string {
  if (typeof args !== "object" || args === null) return "";
  const entries = Object.entries(args).sort(([a], [b]) => Number(b === "command") - Number(a === "command"));
  const text = scrubText(
    entries
      .map(([key, value]) => {
        const shown = typeof value === "string" ? value : JSON.stringify(value);
        return /[\r\n]/.test(shown) ? `${key}:\n${shown}` : `${key}: ${shown}`;
      })
      .join("\n"),
  );
  if (text.length <= MAX) return text;
  const note = `\n… cut: ${text.length} characters in all`;
  return text.slice(0, MAX - note.length) + note;
}
