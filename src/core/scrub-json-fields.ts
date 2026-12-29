export interface JsonFieldReplacement {
  start: number;
  end: number;
  replacement: string;
  contextStart?: number;
}

export interface JsonHoldInfo {
  valueStart: number;
  kind: "string" | "array" | "object" | "ws";
  keyPrefix?: string;
}

interface Frame {
  kind: "object" | "array";
  underSecret: boolean;
  expectKey: boolean;
  pendingKey: string | null;
}

function skipWs(text: string, i: number): number {
  const n = text.length;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) i++;
    else break;
  }
  return i;
}

/** Reads a JSON string starting at quote index `start`; returns inner raw range or null if unclosed. */
function readJsonStringEnd(text: string, start: number): { end: number; unescaped: string } | null {
  const n = text.length;
  let i = start + 1;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 92) {
      i += 2;
      continue;
    }
    if (c === 34) {
      const raw = text.slice(start, i + 1);
      try {
        return { end: i + 1, unescaped: JSON.parse(raw) as string };
      } catch {
        return { end: i + 1, unescaped: text.slice(start + 1, i) };
      }
    }
    i++;
  }
  return null;
}

// In code, `cond ? "password" : "text"` and `case "token": {` look like fields but name no value.
function isCodeLabel(text: string, quote: number, keyEnd: number, valueStart: number): boolean {
  const before = text.slice(Math.max(0, quote - 64), quote).trimEnd();
  const opensBlock = text.charCodeAt(valueStart) === 123;
  return (opensBlock && /\bcase$/.test(before)) || (before.endsWith("?") && text.charCodeAt(keyEnd) !== 58);
}

function mergeSpans(spans: JsonFieldReplacement[]): JsonFieldReplacement[] {
  const out: JsonFieldReplacement[] = [];
  for (const span of spans.sort((a, b) => a.start - b.start)) {
    const last = out[out.length - 1];
    if (last && span.start < last.end) last.end = Math.max(last.end, span.end);
    else out.push(span);
  }
  return out;
}

/** Linear-time scan for JSON secret-field string values (also supports nested arrays/objects and stream holdback). */
export function scanJsonSecretFieldValues(
  text: string,
  isSecretKey: (key: string) => boolean,
  isHarmless: (key: string, value: string) => boolean = () => false,
  atEnd = false,
  collapseOver = Number.POSITIVE_INFINITY,
  inProse = false,
): { spans: JsonFieldReplacement[]; holdFrom: number | null; hold: JsonHoldInfo | null } {
  const spans: JsonFieldReplacement[] = [];
  const n = text.length;
  if (!text.includes('"') || !text.includes(":")) return { spans, holdFrom: null, hold: null };
  let holdFrom: number | null = null;
  let hold: JsonHoldInfo | null = null;
  let i = 0;
  let walked = 0;
  const seenOpeners = new Set<number>();

  while (i < n) {
    const quote = text.indexOf('"', i);
    if (quote === -1) break;
    const keyRes = readJsonStringEnd(text, quote);
    if (keyRes === null) break;
    let j = skipWs(text, keyRes.end);
    if (j >= n || text.charCodeAt(j) !== 58) {
      // Not keyRes.end: after a stray quote, this closing quote can be the one that opens a key.
      i = keyRes.end - 1;
      continue;
    }
    if (!isSecretKey(keyRes.unescaped) || (inProse && isCodeLabel(text, quote, keyRes.end, skipWs(text, j + 1)))) {
      i = keyRes.end;
      continue;
    }
    const colon = j;
    j = skipWs(text, j + 1);
    if (j >= n) {
      if (!atEnd) {
        holdFrom = quote;
        hold = { valueStart: j, kind: "ws", keyPrefix: text.slice(quote, colon + 1) };
      }
      break;
    }
    const ch = text.charCodeAt(j);
    if (ch === 34) {
      const valRes = readJsonStringEnd(text, j);
      if (valRes === null) {
        if (atEnd) {
          spans.push({ start: j + 1, end: n, replacement: "[REDACTED]", contextStart: quote });
          i = n;
          break;
        }
        holdFrom = quote;
        hold = { valueStart: j, kind: "string" };
        break;
      }
      const redacted = valRes.unescaped === "[REDACTED]" || valRes.unescaped === "[REDACTED:VALUE]";
      if (!redacted && !isHarmless(keyRes.unescaped, valRes.unescaped)) {
        spans.push({ start: j + 1, end: valRes.end - 1, replacement: "[REDACTED]", contextStart: quote });
      }
      i = valRes.end;
      continue;
    }
    if (ch === 91 || ch === 123) {
      if (seenOpeners.has(j)) {
        i = j + 1;
        continue;
      }
      if (atEnd && walked > 8 * n) {
        spans.push({ start: j, end: n, replacement: "[REDACTED]", contextStart: quote });
        break;
      }
      const spanCountBefore = spans.length;
      const stack: Frame[] = [{ kind: ch === 123 ? "object" : "array", underSecret: true, expectKey: ch === 123, pendingKey: null }];
      let k = j + 1;
      let aborted = false;
      let cutString = -1;
      while (k < n && stack.length > 0) {
        k = skipWs(text, k);
        if (k >= n) {
          aborted = true;
          break;
        }
        const top = stack[stack.length - 1]!;
        const c = text.charCodeAt(k);
        if (c === 125 || c === 93) {
          stack.pop();
          k++;
          if (stack.length > 0) {
            const parent = stack[stack.length - 1]!;
            if (parent.kind === "object") {
              parent.expectKey = true;
              parent.pendingKey = null;
            }
          }
          continue;
        }
        if (c === 44) {
          k++;
          if (top.kind === "object") {
            top.expectKey = true;
            top.pendingKey = null;
          }
          continue;
        }
        if (c === 58) {
          k++;
          if (top.kind === "object") top.expectKey = false;
          continue;
        }
        if (atEnd && (c === 123 || c === 91)) seenOpeners.add(k);
        if (c === 123) {
          const under = top.underSecret || (top.pendingKey !== null && isSecretKey(top.pendingKey));
          stack.push({ kind: "object", underSecret: under, expectKey: true, pendingKey: null });
          k++;
          continue;
        }
        if (c === 91) {
          const under = top.underSecret || (top.pendingKey !== null && isSecretKey(top.pendingKey));
          stack.push({ kind: "array", underSecret: under, expectKey: false, pendingKey: null });
          k++;
          continue;
        }
        if (c === 34) {
          const s = readJsonStringEnd(text, k);
          if (s === null) {
            aborted = true;
            if (top.underSecret && !(top.kind === "object" && top.expectKey)) cutString = k;
            break;
          }
          if (top.kind === "object" && top.expectKey) {
            top.pendingKey = s.unescaped;
          } else if (top.underSecret && s.unescaped !== "[REDACTED]" && s.unescaped !== "[REDACTED:VALUE]") {
            spans.push({ start: k + 1, end: s.end - 1, replacement: "[REDACTED]", contextStart: quote });
          }
          k = s.end;
          continue;
        }
        k++;
      }
      if (inProse || (atEnd && !aborted)) {
        if (cutString !== -1) spans.push({ start: cutString + 1, end: n, replacement: "[REDACTED]", contextStart: quote });
        walked += k - j;
        if (k - quote > collapseOver) spans.push({ start: j, end: k, replacement: "[REDACTED]", contextStart: quote });
        // A stray quote can put the walk above out of step, so the fields inside are looked at again on their own.
        i = j + 1;
        continue;
      }
      if (aborted) {
        if (atEnd) {
          spans.length = spanCountBefore;
          spans.push({ start: j, end: n, replacement: "[REDACTED]", contextStart: quote });
          i = n;
          break;
        }
        holdFrom = quote;
        hold = { valueStart: j, kind: ch === 123 ? "object" : "array" };
        break;
      }
      if (k - quote > collapseOver) {
        spans.length = spanCountBefore;
        spans.push({ start: j, end: k, replacement: "[REDACTED]", contextStart: quote });
      }
      i = k;
      continue;
    }
    i = j + 1;
  }

  return { spans: atEnd ? mergeSpans(spans) : spans, holdFrom, hold };
}
