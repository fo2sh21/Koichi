export function sanitizeText(input: string): string {
  let out = "";
  let i = 0;
  const n = input.length;
  while (i < n) {
    const code = input.charCodeAt(i)!;
    if (code === 0x1b) {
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
    if (code === 0x9b) {
      i++;
      while (i < n) {
        const c = input.charCodeAt(i)!;
        i++;
        if (c >= 0x40 && c <= 0x7e) break;
      }
      continue;
    }
    if (code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f) {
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
    if (code >= 0x80 && code <= 0x9f) {
      i++;
      continue;
    }
    if (code === 0x0d) {
      if (i + 1 < n && input.charCodeAt(i + 1) === 0x0a) {
        out += "\n";
        i += 2;
      } else {
        i++;
      }
      continue;
    }
    if (code === 0x0a || code === 0x09) {
      out += input[i]!;
      i++;
      continue;
    }
    if (code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f) {
      i++;
      continue;
    }
    if (
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2060 && code <= 0x2064) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0x061c ||
      code === 0xfeff
    ) {
      i++;
      continue;
    }
    out += input[i]!;
    i++;
  }
  return out;
}
