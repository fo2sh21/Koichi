import { homedir } from "node:os";

export interface Span {
  start: number;
  end: number;
}

export const HOME_DIR = homedir();
const HOME_DIR_LOWER = HOME_DIR ? HOME_DIR.toLowerCase() : "";
const HOME_DIR_FWD_LOWER = HOME_DIR_LOWER.replaceAll("\\", "/");

export function mergeSpans(spans: Span[]): Span[] {
  if (spans.length <= 1) return spans;
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Span[] = [spans[0]!];
  for (let i = 1; i < spans.length; i++) {
    const next = spans[i]!;
    const cur = out[out.length - 1]!;
    if (next.start < cur.end) {
      if (next.end > cur.end) cur.end = next.end;
    } else {
      out.push(next);
    }
  }
  return out;
}

export function findHomeDirSpans(text: string, secretSpans: readonly Span[]): Span[] {
  if (!HOME_DIR) return [];
  const spans: Span[] = [];
  const win = process.platform === "win32";
  const needles =
    win && HOME_DIR_FWD_LOWER !== HOME_DIR_LOWER
      ? [HOME_DIR_LOWER, HOME_DIR_FWD_LOWER]
      : [win ? HOME_DIR_LOWER : HOME_DIR];
  const haystack = win ? text.toLowerCase() : text;
  const scanRange = (from: number, to: number) => {
    for (const needle of needles) {
      let idx = from;
      while (idx + HOME_DIR.length <= to) {
        const hit = haystack.indexOf(needle, idx);
        if (hit === -1 || hit + HOME_DIR.length > to) break;
        spans.push({ start: hit, end: hit + HOME_DIR.length });
        idx = hit + HOME_DIR.length;
      }
    }
  };
  let cursor = 0;
  for (const s of secretSpans) {
    if (s.start > cursor) scanRange(cursor, s.start);
    cursor = s.end;
  }
  if (cursor < text.length) scanRange(cursor, text.length);
  return needles.length > 1 && spans.length > 1 ? mergeSpans(spans) : spans;
}
