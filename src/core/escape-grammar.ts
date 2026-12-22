const ESC = 0x1b;
const BEL = 0x07;
const C1_ST = 0x9c;
const C1_CSI = 0x9b;

export interface EscapeScanCache {
  noStringEndFrom: number;
}

export type EscapeMatch =
  | { kind: "string"; end: number; terminated: boolean }
  | { kind: "csi"; end: number; terminated: boolean }
  | { kind: "charset"; end: number }
  | { kind: "esc"; end: number };

/** True when the text ends inside the sequence at `i`, so everything after `i` belongs to it. */
export function endsInsideEscape(text: string, i: number, match: EscapeMatch): boolean {
  if (match.kind === "string") return !match.terminated;
  if (match.kind !== "csi" || match.terminated) return false;
  return csiBodyEnd(text, text.charCodeAt(i) === ESC ? i + 2 : i + 1) >= text.length;
}

export function createEscapeScanCache(): EscapeScanCache {
  return { noStringEndFrom: Number.POSITIVE_INFINITY };
}

export function isAsciiAlnumCode(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isStringIntroAfterEsc(code: number): boolean {
  return code === 0x5d || code === 0x50 || code === 0x58 || code === 0x5e || code === 0x5f;
}

function isC1StringIntro(code: number): boolean {
  return code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f;
}

function findStringEnd(text: string, from: number, cache: EscapeScanCache): number {
  if (from >= cache.noStringEndFrom) return -1;
  const n = text.length;
  for (let j = from; j < n; j++) {
    const c = text.charCodeAt(j);
    if (c === BEL || c === C1_ST) return j + 1;
    if (c === ESC && j + 1 < n && text.charCodeAt(j + 1) === 0x5c) return j + 2;
  }
  if (from < cache.noStringEndFrom) cache.noStringEndFrom = from;
  return -1;
}

function csiBodyEnd(text: string, from: number): number {
  const n = text.length;
  let j = from;
  while (j < n) {
    const c = text.charCodeAt(j);
    if (c >= 0x30 && c <= 0x3f) j++;
    else break;
  }
  while (j < n) {
    const c = text.charCodeAt(j);
    if (c >= 0x20 && c <= 0x2f) j++;
    else break;
  }
  return j;
}

function csiEnd(text: string, from: number): number {
  const j = csiBodyEnd(text, from);
  if (j < text.length) {
    const c = text.charCodeAt(j);
    if (c >= 0x40 && c <= 0x7e) return j + 1;
  }
  return -1;
}

function isCharsetSequence(next: number, third: number): boolean {
  if ((next === 0x28 || next === 0x29) && third >= 0x30 && third <= 0x32) return true;
  return (
    (next === 0x28 || next === 0x29 || next === 0x23 || next === 0x25 || next === 0x2a || next === 0x2b) &&
    isAsciiAlnumCode(third)
  );
}

/**
 * Shared escape-stripping grammar. `end` is the exclusive end of the sequence,
 * or the introducer-only fallback when a string or CSI sequence is unterminated.
 */
export function scanEscapeAt(text: string, i: number, cache: EscapeScanCache): EscapeMatch | null {
  const n = text.length;
  const c = text.charCodeAt(i);
  if (c === ESC) {
    if (i + 1 >= n) return { kind: "esc", end: i + 1 };
    const next = text.charCodeAt(i + 1);
    if (isStringIntroAfterEsc(next)) {
      const end = findStringEnd(text, i + 2, cache);
      return { kind: "string", end: end !== -1 ? end : i + 1, terminated: end !== -1 };
    }
    if (next === 0x5b) {
      const end = csiEnd(text, i + 2);
      return { kind: "csi", end: end !== -1 ? end : i + 1, terminated: end !== -1 };
    }
    if (i + 2 < n && isCharsetSequence(next, text.charCodeAt(i + 2))) {
      return { kind: "charset", end: i + 3 };
    }
    return { kind: "esc", end: i + 2 };
  }
  if (c === C1_CSI) {
    const end = csiEnd(text, i + 1);
    return { kind: "csi", end: end !== -1 ? end : i + 1, terminated: end !== -1 };
  }
  if (isC1StringIntro(c)) {
    const end = findStringEnd(text, i + 1, cache);
    return { kind: "string", end: end !== -1 ? end : i + 1, terminated: end !== -1 };
  }
  return null;
}
