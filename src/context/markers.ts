const NOTE_TAG = /<(\/?harness-note)/gi;

export function escapeMarkers(text: string): string {
  return text.replace(NOTE_TAG, "&lt;$1");
}

export function harnessNote(text: string): string {
  return `<harness-note>\n${escapeUntrustedMarkers(text)}\n</harness-note>`;
}

const OPEN_BRACKETS = new Set([0x3c, 0xff1c, 0xfe64, 0x3008, 0x300a, 0x27e8, 0x2329, 0x276c, 0x276e, 0x2039, 0x02c2, 0x2aa3]);
const SLASHES = new Set([0x2f, 0xff0f, 0x2215, 0x2044, 0x29f8, 0x2571]);
const HYPHENS = new Set([0x2d, 0xff0d, 0xfe63, 0x2212, 0x2010, 0x2011, 0x2012, 0x2013, 0x2014, 0x2015]);

function isWord(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a) || code === 0x5f;
}

function isSeparator(code: number): boolean {
  if (code <= 0x20) return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0b || code === 0x0c;
  return (
    code === 0x00a0 ||
    code === 0x00ad ||
    code === 0x034f ||
    code === 0x061c ||
    code === 0x1680 ||
    code === 0x180e ||
    code === 0x17b4 ||
    code === 0x17b5 ||
    (code >= 0x2000 && code <= 0x200f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202f) ||
    code === 0x205f ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0x3000 ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x3164 ||
    code === 0xffa0 ||
    (code >= 0xfe00 && code <= 0xfe0f) ||
    code === 0xfeff
  );
}

function skipSeparators(text: string, i: number): number {
  while (i < text.length && isSeparator(text.charCodeAt(i))) i++;
  return i;
}

function asciiLower(code: number): number {
  return code >= 0x41 && code <= 0x5a ? code + 0x20 : code;
}

function matchWord(text: string, start: number, word: string): number {
  let p = start;
  for (let k = 0; k < word.length; k++) {
    if (p >= text.length) return -1;
    const expected = word.charCodeAt(k);
    if (expected === 0x2d) {
      if (!HYPHENS.has(text.charCodeAt(p))) return -1;
    } else if (asciiLower(text.charCodeAt(p)) !== expected) {
      return -1;
    }
    p++;
    if (k + 1 < word.length) p = skipSeparators(text, p);
  }
  return p;
}

function matchSkillOrGuide(text: string, start: number, word: "skill" | "guide"): number {
  const end = matchWord(text, start, word);
  if (end < 0) return -1;
  let p = end;
  if (p < text.length && asciiLower(text.charCodeAt(p)) === 0x73) {
    const pluralEnd = p + 1;
    if (pluralEnd >= text.length || !isWord(text.charCodeAt(pluralEnd))) p = pluralEnd;
  }
  if (p < text.length && isWord(text.charCodeAt(p))) return -1;
  return p;
}

function tagEndAt(text: string, bracket: number): number {
  let p = skipSeparators(text, bracket + 1);
  if (p < text.length && SLASHES.has(text.charCodeAt(p))) p = skipSeparators(text, p + 1);
  if (p >= text.length) return -1;
  const lowerFirst = asciiLower(text.charCodeAt(p));
  if (lowerFirst === 0x68) return matchWord(text, p, "harness-note");
  if (lowerFirst !== 0x75) return -1;
  const afterUntrusted = matchWord(text, p, "untrusted");
  if (afterUntrusted < 0) return -1;
  p = skipSeparators(text, afterUntrusted);
  if (p < text.length && HYPHENS.has(text.charCodeAt(p))) p = skipSeparators(text, p + 1);
  if (p >= text.length) return -1;
  const c = asciiLower(text.charCodeAt(p));
  if (c === 0x73) return matchSkillOrGuide(text, p, "skill");
  if (c === 0x67) return matchSkillOrGuide(text, p, "guide");
  if (c === 0x77) return matchWord(text, p, "web-content");
  return -1;
}

export function escapeUntrustedMarkers(text: string): string {
  const parts: string[] = [];
  let copied = 0;
  for (let i = 0; i < text.length; i++) {
    if (!OPEN_BRACKETS.has(text.charCodeAt(i))) continue;
    if (tagEndAt(text, i) < 0) continue;
    parts.push(text.slice(copied, i), "&lt;");
    copied = i + 1;
  }
  if (parts.length === 0) return text;
  parts.push(text.slice(copied));
  return parts.join("");
}
