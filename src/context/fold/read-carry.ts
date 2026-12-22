import type { FoldEntry } from "./index-build.ts";

export const CARRY_MAX_CHARS = 48_000;
export const CARRY_FILE_MAX_CHARS = 12_000;

const OPEN = "<files-read>";
const CLOSE = "</files-read>";

export function filesReadBlock(
  entries: readonly FoldEntry[],
  read: (path: string, maxChars?: number) => string | null,
  stat?: (path: string) => number | null,
): string {
  const newest = new Map<string, { path: string; seq: number; sha256: string | null; lines?: string; truncated: boolean }>();
  for (const e of entries) {
    if (e.kind !== "read") continue;
    const norm = e.path.replaceAll("\\", "/").toLowerCase();
    const prev = newest.get(norm);
    if (prev === undefined || e.seq >= prev.seq) {
      newest.set(norm, {
        path: e.path,
        seq: e.seq,
        sha256: e.sha256,
        ...(e.lines !== undefined ? { lines: e.lines } : {}),
        truncated: e.truncated,
      });
    }
  }
  const ordered = [...newest.values()].sort((a, b) => b.seq - a.seq);
  const shown: string[] = [];
  const hidden: string[] = [];
  let used = 0;
  let pulled = 0;
  for (const { path, sha256, lines, truncated } of ordered) {
    if (used >= CARRY_MAX_CHARS || pulled >= CARRY_MAX_CHARS) {
      hidden.push(path);
      continue;
    }
    let size: number | null = null;
    try {
      size = stat?.(path) ?? null;
    } catch {
      size = null;
    }
    if (size !== null && size > CARRY_FILE_MAX_CHARS * 4) {
      hidden.push(path);
      continue;
    }
    let content: string | null;
    try {
      content = read(path, CARRY_FILE_MAX_CHARS + 1);
    } catch {
      content = null;
    }
    if (content === null) {
      if (sha256 !== null || lines !== undefined || truncated) hidden.push(path);
      continue;
    }
    pulled += content.length;
    if (size !== null && size > Buffer.byteLength(content, "utf8")) {
      hidden.push(path);
      continue;
    }
    if (content.length <= CARRY_FILE_MAX_CHARS && used + content.length <= CARRY_MAX_CHARS) {
      used += content.length;
      shown.push(`--- ${path} (${content.split(/\r?\n/).length} lines)\n${content}`);
    } else {
      hidden.push(path);
    }
  }
  const parts: string[] = [...shown];
  if (hidden.length > 0) parts.push(`Also read before, not shown: ${hidden.join(", ")}`);
  return parts.join("\n");
}

const FRAMED_NAMES = ["fold-cards", "recall-pointer", "files-read", "read-ranges"];

function framingPattern(names: readonly string[]): RegExp {
  const alt = names.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return new RegExp(`<\\/?(?:${alt})\\b`, "gi");
}

const FRAMING_ANY = framingPattern(FRAMED_NAMES);

function escapeMatches(content: string, re: RegExp): string {
  return content.replace(re, (m) => `<\\${m.slice(1)}`);
}

export function escapeCarryFraming(content: string, open: string, close: string): string {
  const names = [open, close]
    .map((tag) => /^<\/?\s*([a-z0-9-]+)/i.exec(tag)?.[1] ?? tag)
    .filter((name, i, all) => all.indexOf(name) === i);
  return escapeMatches(content, framingPattern(names));
}

export function escapeAllFraming(content: string): string {
  FRAMING_ANY.lastIndex = 0;
  return escapeMatches(content, FRAMING_ANY);
}

export function stripLastFramedBlock(text: string, tag: string): string {
  const tokenRe = new RegExp(`<${tag}(?=[\\s/>])[^<>]*>|</${tag}\\s*>`, "gi");
  let open: number | null = null;
  let last: { start: number; end: number } | null = null;
  for (const m of text.matchAll(tokenRe)) {
    const idx = m.index;
    if (idx === undefined) continue;
    if (m[0][1] === "/") {
      if (open !== null) {
        last = { start: open, end: idx + m[0].length };
        open = null;
      }
      continue;
    }
    if (idx === 0 || (idx >= 2 && text[idx - 1] === "\n" && text[idx - 2] === "\n")) open = idx;
  }
  if (last === null) return text;
  const suffix = text.slice(last.end);
  const trimmed = suffix.replace(/^\s+/, "");
  const nextBlock = /^<(?:fold-cards|recall-pointer|files-read|read-ranges)(?=[\s/>])/i.test(trimmed);
  if (trimmed !== "" && !nextBlock && !trimmed.startsWith("## Unresolved verifier errors")) return text;
  return text.slice(0, last.start).replace(/\n+$/, "") + suffix.replace(/^\n+/, "");
}

export function appendFilesRead(text: string, block: string): string {
  if (block === "") return text;
  const safe = escapeAllFraming(block);
  return `${text}\n\n${OPEN}\nCurrent content of files you read before this summary, newest first. It is up to date now; do not read these files again unless you change them.\n${safe}\n${CLOSE}`;
}

export function stripFilesRead(text: string): string {
  return stripLastFramedBlock(text, "files-read");
}
