import { secretsPossiblyIn } from "./scrub-prefilter.ts";

export interface EncodedSpan {
  start: number;
  end: number;
}

export interface DecodedView {
  decoded: string;
  startOf: Int32Array;
  endOf: Int32Array;
}

const B64_RUN = /[A-Za-z0-9+/_-]{4,}(?:\s{1,4}[A-Za-z0-9+/_-]{4,})*={0,2}/g;
const B64_MIN = 16;
const HEX_RUN = /[0-9a-fA-F]{2,}(?:[\s:]{1,2}[0-9a-fA-F]{2,})*/g;
const HEX_MIN = 32;
const MAX_DECODE_DEPTH = 2;
const WS_RE = /[\s]/;
const WS_OR_COLON_RE = /[\s:]/;
const PCT_HEX_RE = /%[0-9a-fA-F]{2}/;

function hexVal(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 70) return code - 55;
  if (code >= 97 && code <= 102) return code - 87;
  return -1;
}

// Leading \b is dropped: bytes decoded before an embedded key are arbitrary and may be word chars.
const derived = new WeakMap<readonly RegExp[], RegExp[]>();
export function decodedPatterns(patterns: readonly RegExp[]): RegExp[] {
  let res = derived.get(patterns);
  if (!res) {
    res = patterns.map((re) => new RegExp(re.source.replace(/^\\b/, ""), re.flags));
    derived.set(patterns, res);
  }
  return res;
}

export function percentDecodeMapped(text: string, maxChars = 1_048_576): DecodedView | null {
  if (!PCT_HEX_RE.test(text)) return null;
  if (text.length > maxChars || Buffer.byteLength(text, "utf8") > maxChars) return null;
  const n = text.length;
  const parts: string[] = [];
  const startOf = new Int32Array(n);
  const endOf = new Int32Array(n);
  let outLen = 0;
  let i = 0;
  let keepFrom = 0;
  let changed = false;

  const flushKept = (from: number, to: number) => {
    if (to <= from) return;
    parts.push(text.slice(from, to));
    for (let k = from; k < to; k++) {
      startOf[outLen] = k;
      endOf[outLen] = k + 1;
      outLen++;
    }
  };

  while (i < n) {
    if (text.charCodeAt(i) === 37 && i + 2 < n) {
      const h1 = hexVal(text.charCodeAt(i + 1));
      const h2 = hexVal(text.charCodeAt(i + 2));
      if (h1 >= 0 && h2 >= 0) {
        flushKept(keepFrom, i);
        const start = i;
        let hasNonAscii = false;
        const bytes: number[] = [];
        while (i + 2 < n && text.charCodeAt(i) === 37) {
          const a = hexVal(text.charCodeAt(i + 1));
          const b = hexVal(text.charCodeAt(i + 2));
          if (a < 0 || b < 0) break;
          const byte = (a << 4) | b;
          if (byte >= 0x80) hasNonAscii = true;
          bytes.push(byte);
          i += 3;
        }
        let chunk: string;
        if (!hasNonAscii) {
          chunk = bytes.length === 1 ? String.fromCharCode(bytes[0]!) : String.fromCharCode(...bytes);
        } else {
          chunk = Buffer.from(bytes).toString("utf8");
        }
        parts.push(chunk);
        for (let k = 0; k < chunk.length; k++) {
          startOf[outLen] = start;
          endOf[outLen] = i;
          outLen++;
        }
        changed = true;
        keepFrom = i;
        continue;
      }
    }
    i++;
  }
  if (!changed) return null;
  flushKept(keepFrom, n);
  return {
    decoded: parts.join(""),
    startOf: startOf.subarray(0, outLen),
    endOf: endOf.subarray(0, outLen),
  };
}

function matchSpans(decoded: string, patterns: readonly RegExp[], loaded: ReadonlySet<string>): EncodedSpan[] {
  const out: EncodedSpan[] = [];
  for (const re of patterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(decoded)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      out.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  for (const secret of secretsPossiblyIn(decoded, loaded)) {
    let pos = 0;
    while ((pos = decoded.indexOf(secret, pos)) !== -1) {
      out.push({ start: pos, end: pos + secret.length });
      pos += secret.length;
    }
  }
  return out;
}

function compact(run: string, at: number, stripColon: boolean): { chars: string; pos: Int32Array | null } {
  const needsCompact = stripColon ? WS_OR_COLON_RE.test(run) : WS_RE.test(run);
  if (!needsCompact) return { chars: run, pos: null };
  const keep: string[] = [];
  const pos = new Int32Array(run.length);
  let k = 0;
  for (let i = 0; i < run.length; i++) {
    const c = run.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11 || (stripColon && c === 58)) continue;
    keep.push(run[i]!);
    pos[k++] = at + i;
  }
  return { chars: keep.join(""), pos: pos.subarray(0, k) };
}

function base64Spans(text: string, match: (decoded: string) => EncodedSpan[]): EncodedSpan[] {
  const out: EncodedSpan[] = [];
  for (const run of text.matchAll(B64_RUN)) {
    const at = run.index!;
    const { chars, pos } = compact(run[0], at, false);
    if (chars.length < B64_MIN) continue;
    for (let a = 0; a < 4; a++) {
      const decoded = Buffer.from(chars.slice(a), "base64").toString("latin1");
      const hits = match(decoded);
      for (let h = 0; h < hits.length; h++) {
        const hit = hits[h]!;
        const s = a + Math.floor(hit.start / 3) * 4;
        const e = Math.min(chars.length, a + Math.floor((hit.end - 1) / 3) * 4 + 4);
        out.push({
          start: pos ? pos[s]! : at + s,
          end: (pos ? pos[e - 1]! : at + e - 1) + 1,
        });
      }
    }
  }
  return out;
}

function hexSpans(text: string, match: (decoded: string) => EncodedSpan[]): EncodedSpan[] {
  const out: EncodedSpan[] = [];
  for (const run of text.matchAll(HEX_RUN)) {
    const at = run.index!;
    const { chars, pos } = compact(run[0], at, true);
    if (chars.length < HEX_MIN) continue;
    for (let a = 0; a < 2; a++) {
      const body = chars.slice(a);
      const decoded = Buffer.from(body.slice(0, body.length - (body.length % 2)), "hex").toString("latin1");
      const hits = match(decoded);
      for (let h = 0; h < hits.length; h++) {
        const hit = hits[h]!;
        const s = a + hit.start * 2;
        const e = a + hit.end * 2 - 1;
        out.push({
          start: pos ? pos[s]! : at + s,
          end: (pos ? pos[e]! : at + e) + 1,
        });
      }
    }
  }
  return out;
}

function percentSpans(text: string, maxChars: number, match: (decoded: string) => EncodedSpan[]): EncodedSpan[] {
  const view = percentDecodeMapped(text, maxChars);
  if (view === null) return [];
  const hits = match(view.decoded);
  if (hits.length === 0) return [];
  const out: EncodedSpan[] = [];
  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i]!;
    out.push({ start: view.startOf[hit.start]!, end: view.endOf[hit.end - 1]! });
  }
  return out;
}

/** Finds spans matching patterns or loaded secrets across up to two decode layers (percent, base64, hex). */
export function encodedSecretSpans(
  text: string,
  patterns: readonly RegExp[],
  loaded: ReadonlySet<string>,
  maxChars: number,
): EncodedSpan[] {
  if (text.length > maxChars) return [];
  const res = decodedPatterns(patterns);
  const layer = (depth: number) => (decoded: string): EncodedSpan[] => {
    const hits = matchSpans(decoded, res, loaded);
    if (depth >= MAX_DECODE_DEPTH) return hits;
    const inner = layer(depth + 1);
    const out = hits;
    for (const s of percentSpans(decoded, maxChars, inner)) out.push(s);
    for (const s of base64Spans(decoded, inner)) out.push(s);
    for (const s of hexSpans(decoded, inner)) out.push(s);
    return out;
  };
  const first = layer(1);
  const out: EncodedSpan[] = [];
  for (const s of percentSpans(text, maxChars, first)) out.push(s);
  for (const s of base64Spans(text, first)) out.push(s);
  for (const s of hexSpans(text, first)) out.push(s);
  return out;
}
