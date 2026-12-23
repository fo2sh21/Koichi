import type { ReplacementSpan } from "./scrub-stream.ts";

const CUT_NOTE_RE = /(?:\.{3}|…)\s?\[(?:cut|truncated)\]$/;

/**
 * Joins known-secret spans with password-field spans. A field that reaches past the secret inside it
 * is hidden as one piece, because hiding only the secret would show the rest of the field.
 */
export function joinSecretAndFieldSpans(
  text: string,
  secrets: readonly { start: number; end: number }[],
  fields: readonly ReplacementSpan[],
): ReplacementSpan[] {
  // The note that says output was cut is ours, not part of the value.
  const note = CUT_NOTE_RE.exec(text.slice(-32));
  const valueEnd = text.length - (note ? note[0].length : 0);
  const all = [
    ...secrets.map((s) => ({ start: s.start, end: s.end, field: undefined as ReplacementSpan | undefined })),
    ...fields.map((f) => ({ start: f.start, end: f.end === text.length ? Math.max(f.start, valueEnd) : f.end, field: f as ReplacementSpan | undefined })),
  ].sort((a, b) => a.start - b.start || b.end - a.end);
  const out: ReplacementSpan[] = [];
  let secretEnd = -1;
  for (const s of all) {
    const last = out[out.length - 1];
    if (!last || s.start >= last.end) {
      out.push(s.field ? { ...s.field } : { start: s.start, end: s.end, replacement: "[REDACTED:VALUE]" });
      secretEnd = s.field ? -1 : s.end;
      continue;
    }
    if (s.field && s.end > secretEnd && last.replacement === "[REDACTED:VALUE]") {
      last.replacement = s.field.replacement;
      last.contextStart = s.field.contextStart;
    }
    if (!s.field) secretEnd = Math.max(secretEnd, s.end);
    last.end = Math.max(last.end, s.end);
  }
  return out;
}
