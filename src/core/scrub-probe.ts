import { isStrippedFormatCodePoint } from "./text-sanitize.ts";
import { createEscapeScanCache, isAsciiAlnumCode, scanEscapeAt, type EscapeMatch } from "./escape-grammar.ts";

export interface ProbeView {
  text: string;
  startOf: number[];
  endOf: number[];
}

const NEEDS_TERMINAL_STRIP_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
const NEEDS_PROBE_RE =
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u00ad\u034f\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\u3164\ufe00-\ufe0f\ufeff\uffa0\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]|\r(?!\n)/u;

function isControlToStrip(code: number): boolean {
  return (
    code <= 0x08 ||
    code === 0x0b ||
    code === 0x0c ||
    (code >= 0x0e && code <= 0x1f) ||
    (code >= 0x7f && code <= 0x9f)
  );
}

function legacyEscapeEnd(text: string, i: number, match: EscapeMatch): number {
  if (match.kind === "charset") return match.end;
  if (match.kind === "string" || match.kind === "csi") return match.terminated ? match.end : i + 1;
  if (match.end === i + 1) return i + 1;
  return isAsciiAlnumCode(text.charCodeAt(i + 1)) ? i + 2 : i + 1;
}

export function stripTerminalEscapes(text: string): string {
  if (!NEEDS_TERMINAL_STRIP_RE.test(text)) return text;
  const n = text.length;
  const st = createEscapeScanCache();
  let out = "";
  let keepFrom = 0;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (!isControlToStrip(c)) {
      i++;
      continue;
    }
    if (i > keepFrom) out += text.slice(keepFrom, i);
    const match = scanEscapeAt(text, i, st);
    const escEnd = match ? legacyEscapeEnd(text, i, match) : -1;
    i = escEnd !== -1 ? escEnd : i + 1;
    keepFrom = i;
  }
  if (keepFrom < n) out += text.slice(keepFrom);
  return out;
}

/** Builds a clean detection probe with maps back to original indices; returns null when nothing is stripped. */
export function buildCleanProbe(text: string): ProbeView | null {
  if (!NEEDS_PROBE_RE.test(text)) return null;
  const n = text.length;
  const st = createEscapeScanCache();
  const parts: string[] = [];
  const startOf: number[] = [];
  const endOf: number[] = [];
  let keepFrom = 0;
  let i = 0;
  let changed = false;

  const flushKept = (from: number, to: number) => {
    if (to <= from) return;
    parts.push(text.slice(from, to));
    for (let k = from; k < to; k++) {
      startOf.push(k);
      endOf.push(k + 1);
    }
  };

  while (i < n) {
    const cp = text.codePointAt(i)!;
    const len = cp > 0xffff ? 2 : 1;
    const c = text.charCodeAt(i);
    let skipEnd = -1;
    if (isControlToStrip(c)) {
      const match = scanEscapeAt(text, i, st);
      skipEnd = match ? match.end : i + 1;
    } else if (isStrippedFormatCodePoint(cp) || cp === 0x034f) {
      skipEnd = i + len;
    } else if (c === 0x0d && !(i + 1 < n && text.charCodeAt(i + 1) === 0x0a)) {
      // Only a lone \r is stripped; \r\n stays intact so adjacent lines never join into one match.
      skipEnd = i + 1;
    }
    if (skipEnd !== -1) {
      flushKept(keepFrom, i);
      changed = true;
      i = skipEnd;
      keepFrom = i;
    } else {
      i += len;
    }
  }
  if (!changed) return null;
  flushKept(keepFrom, n);
  return { text: parts.join(""), startOf, endOf };
}
