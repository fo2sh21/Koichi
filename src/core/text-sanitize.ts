import { createEscapeScanCache, endsInsideEscape, scanEscapeAt } from "./escape-grammar.ts";

export function isStrippedFormatCodePoint(cp: number): boolean {
  return (
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    (cp >= 0x2066 && cp <= 0x2069) ||
    cp === 0x061c ||
    cp === 0xfeff ||
    cp === 0x00ad ||
    cp === 0x115f ||
    cp === 0x1160 ||
    cp === 0x180e ||
    cp === 0x2028 ||
    cp === 0x2029 ||
    cp === 0x3164 ||
    cp === 0xffa0 ||
    (cp >= 0xfe00 && cp <= 0xfe0f) ||
    (cp >= 0xe0000 && cp <= 0xe007f) ||
    (cp >= 0xe0100 && cp <= 0xe01ef)
  );
}

export function sanitizeText(input: string): string {
  let out = "";
  let i = 0;
  const n = input.length;
  const escCache = createEscapeScanCache();
  while (i < n) {
    const cp = input.codePointAt(i)!;
    const len = cp > 0xffff ? 2 : 1;
    if (cp === 0x1b || (cp >= 0x80 && cp <= 0x9f)) {
      const match = scanEscapeAt(input, i, escCache);
      if (match) {
        if (endsInsideEscape(input, i, match)) break;
        i = match.end;
        continue;
      }
      if (cp >= 0x80 && cp <= 0x9f) {
        i += len;
        continue;
      }
    }
    if (cp === 0x0d) {
      if (i + 1 < n && input.charCodeAt(i + 1) === 0x0a) {
        out += "\n";
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (cp === 0x0a || cp === 0x09) {
      out += String.fromCodePoint(cp);
      i += len;
      continue;
    }
    if (cp <= 0x08 || cp === 0x0b || cp === 0x0c || (cp >= 0x0e && cp <= 0x1f) || cp === 0x7f) {
      i += len;
      continue;
    }
    if (isStrippedFormatCodePoint(cp)) {
      i += len;
      continue;
    }
    out += String.fromCodePoint(cp);
    i += len;
  }
  return out;
}
