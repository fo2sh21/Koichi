import { isStrippedFormatCodePoint } from "./text-sanitize.ts";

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

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isAsciiAlnum(code: number): boolean {
  return isAsciiDigit(code) || isAsciiLetter(code);
}

interface TermState {
  noBelFrom: number;
  noStFrom: number;
  noC1StFrom: number;
}

function findStringTerminator(text: string, from: number, allowBel: boolean, allowC1St: boolean, st: TermState): number {
  if ((!allowBel || from >= st.noBelFrom) && from >= st.noStFrom && (!allowC1St || from >= st.noC1StFrom)) {
    return -1;
  }
  const n = text.length;
  for (let j = from; j < n; j++) {
    const c = text.charCodeAt(j);
    if (allowBel && c === 0x07) return j + 1;
    if (allowC1St && c === 0x9c) return j + 1;
    if (c === 0x1b && j + 1 < n && text.charCodeAt(j + 1) === 0x5c) return j + 2;
  }
  if (allowBel && from < st.noBelFrom) st.noBelFrom = from;
  if (from < st.noStFrom) st.noStFrom = from;
  if (allowC1St && from < st.noC1StFrom) st.noC1StFrom = from;
  return -1;
}

function csiEnd(text: string, from: number): number {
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
  if (j < n) {
    const c = text.charCodeAt(j);
    if (c >= 0x40 && c <= 0x7e) return j + 1;
  }
  return -1;
}

function escapeEndAt(text: string, i: number, st: TermState): number {
  const n = text.length;
  const c = text.charCodeAt(i);
  if (c === 0x1b) {
    if (i + 1 >= n) return i + 1;
    const next = text.charCodeAt(i + 1);
    if (next === 0x5d) {
      // OSC: allows Windows backslashes inside unless followed by ESC \.
      const end = findStringTerminator(text, i + 2, true, false, st);
      return end !== -1 ? end : i + 1;
    }
    if (next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
      // DCS (P), SOS (X), PM (^), APC (_).
      const end = findStringTerminator(text, i + 2, false, true, st);
      return end !== -1 ? end : i + 1;
    }
    if (next === 0x5b) {
      const end = csiEnd(text, i + 2);
      return end !== -1 ? end : i + 1;
    }
    if (i + 2 < n) {
      const third = text.charCodeAt(i + 2);
      if ((next === 0x28 || next === 0x29) && third >= 0x30 && third <= 0x32) return i + 3;
      if ((next === 0x28 || next === 0x29 || next === 0x23 || next === 0x25 || next === 0x2a || next === 0x2b) && isAsciiAlnum(third)) {
        return i + 3;
      }
    }
    if (isAsciiAlnum(next)) return i + 2;
    return i + 1;
  }
  if (c === 0x9b) {
    const end = csiEnd(text, i + 1);
    return end !== -1 ? end : i + 1;
  }
  if (c === 0x9d) {
    const end = findStringTerminator(text, i + 1, true, true, st);
    return end !== -1 ? end : i + 1;
  }
  if (c === 0x90 || c === 0x98 || c === 0x9e || c === 0x9f) {
    const end = findStringTerminator(text, i + 1, false, true, st);
    return end !== -1 ? end : i + 1;
  }
  return -1;
}

function probeEscapeEndAt(text: string, i: number, st: TermState): number {
  const end = escapeEndAt(text, i, st);
  if (end !== i + 1 || i + 1 >= text.length || text.charCodeAt(i) !== 0x1b) return end;
  const next = text.charCodeAt(i + 1);
  // Unterminated string introducers and CSI keep escapeEndAt's introducer-only result.
  if (next === 0x5b || next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) return end;
  if (next >= 0x20 && next <= 0x7e && !isAsciiAlnum(next)) return i + 2;
  return end;
}

export function stripTerminalEscapes(text: string): string {
  if (!NEEDS_TERMINAL_STRIP_RE.test(text)) return text;
  const n = text.length;
  const st: TermState = { noBelFrom: n + 1, noStFrom: n + 1, noC1StFrom: n + 1 };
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
    const escEnd = escapeEndAt(text, i, st);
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
  const st: TermState = { noBelFrom: n + 1, noStFrom: n + 1, noC1StFrom: n + 1 };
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
      const escEnd = probeEscapeEndAt(text, i, st);
      skipEnd = escEnd !== -1 ? escEnd : i + 1;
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
