const NOTE_TAG = /<(\/?harness-note)/gi;

export function escapeMarkers(text: string): string {
  return text.replace(NOTE_TAG, "&lt;$1");
}

export function harnessNote(text: string): string {
  return `<harness-note>\n${escapeUntrustedMarkers(text)}\n</harness-note>`;
}

const OPEN_BRACKETS = new Set([0x3c, 0xff1c, 0xfe64, 0x3008, 0x300a, 0x27e8, 0x27ea, 0x2329, 0x276c, 0x276e, 0x2039, 0x02c2, 0x2aa3]);
const SLASHES = new Set([0x2f, 0x5c, 0xff0f, 0x2215, 0x2044, 0x29f8, 0x2571, 0xfe68]);
const HYPHENS = new Set([0x2d, 0xff0d, 0xfe63, 0x2212, 0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015, 0x2043, 0x02d7, 0xfe58, 0x1806]);
const INVISIBLE = /[\s\p{Cf}\p{M}\p{Cc}]/u;
const invisibleCache = new Map<number, boolean>();

function foldWidth(cp: number): number {
  return cp >= 0xff01 && cp <= 0xff5e ? cp - 0xfee0 : cp;
}

function isInvisible(cp: number): boolean {
  if (cp <= 0x20) return true;
  if ((cp >= 0x7f && cp <= 0x9f) || cp === 0xa0 || cp === 0x115f || cp === 0x1160 || cp === 0x3164 || cp === 0xffa0) return true;
  if (cp < 0xad) return false;
  const cached = invisibleCache.get(cp);
  if (cached !== undefined) return cached;
  const result = INVISIBLE.test(String.fromCodePoint(cp));
  if (invisibleCache.size < 4096) invisibleCache.set(cp, result);
  return result;
}

function readCodePoint(text: string, i: number): { cp: number; next: number } {
  const cp = text.codePointAt(i)!;
  return { cp, next: i + (cp > 0xffff ? 2 : 1) };
}

function isWord(cp: number): boolean {
  const code = foldWidth(cp);
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
}

function skipSeparators(text: string, i: number): number {
  let p = i;
  while (p < text.length) {
    const { cp, next } = readCodePoint(text, p);
    if (!isInvisible(cp)) break;
    p = next;
  }
  return p;
}

function asciiLower(cp: number): number {
  const code = foldWidth(cp);
  return code >= 0x41 && code <= 0x5a ? code + 0x20 : code;
}

function isSlash(cp: number): boolean {
  return SLASHES.has(cp) || SLASHES.has(foldWidth(cp));
}

function isHyphen(cp: number): boolean {
  return HYPHENS.has(cp) || HYPHENS.has(foldWidth(cp));
}

function matchWord(text: string, start: number, word: string): number {
  let p = start;
  for (let k = 0; k < word.length; k++) {
    if (p >= text.length) return -1;
    const { cp, next } = readCodePoint(text, p);
    const expected = word.charCodeAt(k);
    if (expected === 0x2d) {
      if (!isHyphen(cp)) return -1;
    } else if (asciiLower(cp) !== expected) {
      return -1;
    }
    p = next;
    if (k + 1 < word.length) p = skipSeparators(text, p);
  }
  return p;
}

function matchSkillOrGuide(text: string, start: number, word: "skill" | "guide"): number {
  const end = matchWord(text, start, word);
  if (end < 0) return -1;
  let p = end;
  if (p < text.length) {
    const at = readCodePoint(text, p);
    if (asciiLower(at.cp) === 0x73) {
      const pluralEnd = at.next;
      if (pluralEnd >= text.length || !isWord(readCodePoint(text, pluralEnd).cp)) p = pluralEnd;
    }
  }
  if (p < text.length && isWord(readCodePoint(text, p).cp)) return -1;
  return p;
}

function tagEndAt(text: string, bracket: number): number {
  let p = skipSeparators(text, bracket + 1);
  if (p < text.length) {
    const at = readCodePoint(text, p);
    if (isSlash(at.cp)) p = skipSeparators(text, at.next);
  }
  if (p >= text.length) return -1;
  const lowerFirst = asciiLower(readCodePoint(text, p).cp);
  if (lowerFirst === 0x68) return matchWord(text, p, "harness-note");
  if (lowerFirst !== 0x75) return -1;
  const afterUntrusted = matchWord(text, p, "untrusted");
  if (afterUntrusted < 0) return -1;
  p = skipSeparators(text, afterUntrusted);
  if (p < text.length) {
    const at = readCodePoint(text, p);
    if (isHyphen(at.cp)) p = skipSeparators(text, at.next);
  }
  if (p >= text.length) return -1;
  const c = asciiLower(readCodePoint(text, p).cp);
  if (c === 0x73) return matchSkillOrGuide(text, p, "skill");
  if (c === 0x67) return matchSkillOrGuide(text, p, "guide");
  if (c === 0x77) return matchWord(text, p, "web-content");
  if (c === 0x6d) return matchWord(text, p, "mcp-tool");
  if (c === 0x68) return matchWord(text, p, "hook-reason");
  return -1;
}

function tagNameEndAt(text: string, bracket: number, tagName: string): number {
  let p = skipSeparators(text, bracket + 1);
  if (p < text.length) {
    const at = readCodePoint(text, p);
    if (isSlash(at.cp)) p = skipSeparators(text, at.next);
  }
  if (p >= text.length) return -1;
  return matchWord(text, p, tagName);
}

function escapeMatching(text: string, matches: (text: string, bracket: number) => boolean): string {
  const parts: string[] = [];
  let copied = 0;
  let i = 0;
  while (i < text.length) {
    const { cp, next } = readCodePoint(text, i);
    if (OPEN_BRACKETS.has(foldWidth(cp)) && matches(text, i)) {
      parts.push(text.slice(copied, i), "&lt;");
      copied = next;
    }
    i = next;
  }
  if (parts.length === 0) return text;
  parts.push(text.slice(copied));
  return parts.join("");
}

export function escapeTagMarkers(text: string, tagName: string): string {
  return escapeMatching(text, (t, bracket) => tagNameEndAt(t, bracket, tagName) >= 0);
}

export function escapeUntrustedMarkers(text: string): string {
  return escapeMatching(text, (t, bracket) => tagEndAt(t, bracket) >= 0);
}
