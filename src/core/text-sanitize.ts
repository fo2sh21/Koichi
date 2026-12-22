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
  while (i < n) {
    const cp = input.codePointAt(i)!;
    const len = cp > 0xffff ? 2 : 1;
    if (cp === 0x1b) {
      const next = i + 1 < n ? input.charCodeAt(i + 1)! : -1;
      if (next === 0x5b) {
        i += 2;
        while (i < n) {
          const c = input.charCodeAt(i)!;
          i++;
          if (c >= 0x40 && c <= 0x7e) break;
        }
        continue;
      }
      if (next === 0x5d || next === 0x50 || next === 0x58 || next === 0x5e || next === 0x5f) {
        i += 2;
        while (i < n) {
          const c = input.charCodeAt(i)!;
          if (c === 0x07 || c === 0x9c) {
            i++;
            break;
          }
          if (c === 0x1b && i + 1 < n && input.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i++;
        }
        continue;
      }
      if (next === -1) {
        i++;
        continue;
      }
      i += 2;
      continue;
    }
    if (cp === 0x9b) {
      i++;
      while (i < n) {
        const c = input.charCodeAt(i)!;
        i++;
        if (c >= 0x40 && c <= 0x7e) break;
      }
      continue;
    }
    if (cp === 0x90 || cp === 0x98 || cp === 0x9d || cp === 0x9e || cp === 0x9f) {
      i++;
      while (i < n) {
        const c = input.charCodeAt(i)!;
        if (c === 0x07 || c === 0x9c) {
          i++;
          break;
        }
        if (c === 0x1b && i + 1 < n && input.charCodeAt(i + 1) === 0x5c) {
          i += 2;
          break;
        }
        i++;
      }
      continue;
    }
    if (cp >= 0x80 && cp <= 0x9f) {
      i += len;
      continue;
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
