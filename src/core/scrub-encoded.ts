type Span = { start: number; end: number };

const B64_RUN = /[A-Za-z0-9+/_-]{4,}(?:\s{1,4}[A-Za-z0-9+/_-]{4,})*={0,2}/g;
const B64_MIN = 16;
const HEX_RUN = /[0-9a-fA-F]{2,}(?:[\s:]{1,2}[0-9a-fA-F]{2,})*/g;
const HEX_MIN = 32;
const NESTED_LAYERS = 1;

// Leading \b is dropped: bytes decoded before an embedded key are arbitrary and may be word chars.
const derived = new WeakMap<readonly RegExp[], RegExp[]>();
function decodedPatterns(patterns: readonly RegExp[]): RegExp[] {
  let res = derived.get(patterns);
  if (!res) {
    res = patterns.map((re) => new RegExp(re.source.replace(/^\\b/, ""), re.flags));
    derived.set(patterns, res);
  }
  return res;
}

function matchSpans(decoded: string, patterns: readonly RegExp[], loaded: ReadonlySet<string>): Span[] {
  const out: Span[] = [];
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
  for (const secret of loaded) {
    let pos = 0;
    while ((pos = decoded.indexOf(secret, pos)) !== -1) {
      out.push({ start: pos, end: pos + secret.length });
      pos += secret.length;
    }
  }
  return out;
}

function compact(run: string, at: number): { chars: string; pos: number[] } {
  const keep: string[] = [];
  const pos: number[] = [];
  for (let i = 0; i < run.length; i++) {
    const c = run[i]!;
    if (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v") continue;
    keep.push(c);
    pos.push(at + i);
  }
  return { chars: keep.join(""), pos };
}

function base64Spans(text: string, match: (decoded: string) => Span[]): Span[] {
  const out: Span[] = [];
  for (const run of text.matchAll(B64_RUN)) {
    const { chars, pos } = compact(run[0], run.index!);
    if (chars.length < B64_MIN) continue;
    for (let a = 0; a < 4; a++) {
      const decoded = Buffer.from(chars.slice(a), "base64").toString("latin1");
      for (const hit of match(decoded)) {
        const s = a + Math.floor(hit.start / 3) * 4;
        const e = Math.min(chars.length, a + Math.floor((hit.end - 1) / 3) * 4 + 4);
        out.push({ start: pos[s]!, end: pos[e - 1]! + 1 });
      }
    }
  }
  return out;
}

function hexSpans(text: string, match: (decoded: string) => Span[]): Span[] {
  const out: Span[] = [];
  for (const run of text.matchAll(HEX_RUN)) {
    const { chars, pos } = compact(run[0].replaceAll(":", " "), run.index!);
    if (chars.length < HEX_MIN) continue;
    for (let a = 0; a < 2; a++) {
      const body = chars.slice(a);
      const decoded = Buffer.from(body.slice(0, body.length - (body.length % 2)), "hex").toString("latin1");
      for (const hit of match(decoded)) {
        out.push({ start: pos[a + hit.start * 2]!, end: pos[a + hit.end * 2 - 1]! + 1 });
      }
    }
  }
  return out;
}

export function encodedSecretSpans(text: string, patterns: readonly RegExp[], loaded: ReadonlySet<string>, maxChars: number): Span[] {
  if (text.length > maxChars) return [];
  const res = decodedPatterns(patterns);
  const layer = (depth: number) => (decoded: string): Span[] => {
    const hits = matchSpans(decoded, res, loaded);
    if (depth === 0) return hits;
    const inner = layer(depth - 1);
    return [...hits, ...base64Spans(decoded, inner), ...hexSpans(decoded, inner)];
  };
  const match = layer(NESTED_LAYERS);
  return [...base64Spans(text, match), ...hexSpans(text, match)];
}
