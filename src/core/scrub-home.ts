import { homedir } from "node:os";

export interface Span {
  start: number;
  end: number;
}

export const HOME_DIR = homedir();

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function isHomeNameChar(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 45 ||
    code === 46
  );
}

function buildWinHomeRegex(homeDir: string): RegExp | null {
  const parts = homeDir.split(/[/\\]+/).filter((p) => p.length > 0);
  if (parts.length < 2) return null;
  // JSON text doubles each backslash, and JSON inside JSON doubles it again.
  const sep = String.raw`(?:\\{1,8}|/)`;
  if (/^[A-Za-z]:$/.test(parts[0]!)) {
    const drive = escapeRe(parts[0]![0]!);
    const restParts = parts.slice(1).map(escapeRe);
    const winBody = `${drive}:${sep}${restParts.join(sep)}`;
    const msysBody = `(?<![A-Za-z0-9_])/${drive}/${restParts.join("/")}`;
    return new RegExp(`(?:${winBody}|${msysBody})(?![A-Za-z0-9_.-])`, "gi");
  }
  return new RegExp(`${parts.map(escapeRe).join(sep)}(?![A-Za-z0-9_.-])`, "gi");
}

const WIN_HOME_RE = process.platform === "win32" && HOME_DIR ? buildWinHomeRegex(HOME_DIR) : null;

export function mergeSpans(spans: Span[]): Span[] {
  if (spans.length <= 1) return spans;
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Span[] = [spans[0]!];
  for (let i = 1; i < spans.length; i++) {
    const next = spans[i]!;
    const cur = out[out.length - 1]!;
    if (next.start < cur.end) {
      if (next.end > cur.end) cur.end = next.end;
    } else {
      out.push(next);
    }
  }
  return out;
}

export function findHomeDirSpans(text: string, secretSpans: readonly Span[]): Span[] {
  if (!HOME_DIR) return [];
  const spans: Span[] = [];
  const scanRange = (from: number, to: number) => {
    if (WIN_HOME_RE !== null) {
      const slice = from === 0 && to === text.length ? text : text.slice(from, to);
      WIN_HOME_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = WIN_HOME_RE.exec(slice)) !== null) {
        if (m[0].length === 0) {
          WIN_HOME_RE.lastIndex++;
          continue;
        }
        const start = from + m.index;
        const end = start + m[0].length;
        // Guard against a boundary cut inside the slice matching a prefix of a longer sibling folder name.
        if (end < text.length && isHomeNameChar(text.charCodeAt(end))) continue;
        if (from > 0 && m.index === 0 && slice.startsWith("/") && isHomeNameChar(text.charCodeAt(from - 1))) continue;
        spans.push({ start, end });
      }
      return;
    }
    let idx = from;
    while (idx + HOME_DIR.length <= to) {
      const hit = text.indexOf(HOME_DIR, idx);
      if (hit === -1 || hit + HOME_DIR.length > to) break;
      const end = hit + HOME_DIR.length;
      if (end === text.length || !isHomeNameChar(text.charCodeAt(end))) {
        spans.push({ start: hit, end });
      }
      idx = end;
    }
  };
  let cursor = 0;
  for (const s of secretSpans) {
    if (s.start > cursor) scanRange(cursor, s.start);
    cursor = s.end;
  }
  if (cursor < text.length) scanRange(cursor, text.length);
  return spans;
}
