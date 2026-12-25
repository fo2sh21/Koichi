import type { z } from "zod";
import type { DiffFile, DiffHunk, DiffLine } from "../protocol/files.ts";

export type DiffLineValue = z.infer<typeof DiffLine>;
export type DiffHunkValue = z.infer<typeof DiffHunk>;
export type DiffFileValue = z.infer<typeof DiffFile>;

export function tooLargeFile(path: string, status: DiffFileValue["status"], oldPath?: string): DiffFileValue {
  return { path, status, ...(oldPath !== undefined ? { oldPath } : {}), added: 0, removed: 0, hunks: [], tooLarge: true };
}

/** Reads `git diff --name-status -z`. */
export function parseNameStatus(raw: string): DiffFileValue[] {
  // Every name ends with a NUL, so the last part is empty or a cut-off name.
  const parts = raw.split("\0").slice(0, -1);
  const out: DiffFileValue[] = [];
  for (let i = 0; i + 1 < parts.length; ) {
    const code = parts[i++]!;
    const path = parts[i++]!;
    if (code.startsWith("R") || code.startsWith("C")) {
      const to = parts[i++];
      if (!to) break;
      out.push(code.startsWith("R") ? tooLargeFile(to, "renamed", path) : tooLargeFile(to, "added"));
    } else if (path.length > 0) out.push(tooLargeFile(path, code === "A" ? "added" : code === "D" ? "deleted" : "modified"));
  }
  return out;
}

export function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch !== "\\") {
      for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
      continue;
    }
    const next = inner[i + 1];
    if (next === undefined) {
      bytes.push(0x5c);
      break;
    }
    i++;
    if (next === "\\") bytes.push(0x5c);
    else if (next === '"') bytes.push(0x22);
    else if (next === "a") bytes.push(0x07);
    else if (next === "b") bytes.push(0x08);
    else if (next === "f") bytes.push(0x0c);
    else if (next === "n") bytes.push(0x0a);
    else if (next === "r") bytes.push(0x0d);
    else if (next === "t") bytes.push(0x09);
    else if (next === "v") bytes.push(0x0b);
    else if (/^[0-7]$/.test(next) && /^[0-7]{2}$/.test(inner.slice(i + 1, i + 3))) {
      bytes.push(parseInt(next + inner.slice(i + 1, i + 3), 8));
      i += 2;
    } else {
      for (const b of Buffer.from(next, "utf8")) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripPrefix(p: string, prefix: string): string {
  return p.startsWith(prefix) ? p.slice(prefix.length) : p;
}

function scanQuotedEnd(s: string, start: number): number {
  for (let i = start + 1; i < s.length; i++) {
    if (s[i] === "\\") {
      i++;
      continue;
    }
    if (s[i] === '"') return i + 1;
  }
  return -1;
}

function parseDiffGitHeader(rest: string): { oldPath: string; newPath: string } | null {
  if (rest.startsWith('"')) {
    const end = scanQuotedEnd(rest, 0);
    if (end < 0 || rest[end] !== " ") return null;
    const oldRaw = unquoteGitPath(rest.slice(0, end));
    const right = rest.slice(end + 1);
    const newRaw = right.startsWith('"') ? unquoteGitPath(right) : right;
    return { oldPath: stripPrefix(oldRaw, "a/"), newPath: stripPrefix(newRaw, "b/") };
  }
  const quotedSecond = rest.indexOf(' "b/');
  if (quotedSecond >= 0) {
    const oldRaw = rest.slice(0, quotedSecond);
    const newRaw = unquoteGitPath(rest.slice(quotedSecond + 1));
    return { oldPath: stripPrefix(oldRaw, "a/"), newPath: stripPrefix(newRaw, "b/") };
  }
  if (!rest.startsWith("a/")) return null;
  const markers: number[] = [];
  let pos = 2;
  while ((pos = rest.indexOf(" b/", pos)) >= 0) {
    markers.push(pos);
    pos += 3;
  }
  if (markers.length === 0) return null;
  if (markers.length === 1) {
    const idx = markers[0]!;
    return { oldPath: rest.slice(2, idx), newPath: rest.slice(idx + 3) };
  }
  for (const idx of markers) {
    const a = rest.slice(2, idx);
    const b = rest.slice(idx + 3);
    if (a === b) return { oldPath: a, newPath: b };
  }
  const first = markers[0]!;
  return { oldPath: rest.slice(2, first), newPath: rest.slice(first + 3) };
}

interface BuildingDiffFile {
  status: DiffFileValue["status"];
  headerOldPath: string | undefined;
  headerNewPath: string | undefined;
  minusPath: string | undefined;
  plusPath: string | undefined;
  renameFrom: string | undefined;
  renameTo: string | undefined;
  isBinary: boolean;
  isSpecialMode: boolean;
  hunks: DiffHunkValue[];
  currentHunk: DiffHunkValue | null;
  added: number;
  removed: number;
}

function finalizeGitDiffFile(b: BuildingDiffFile): DiffFileValue | null {
  if (b.isBinary || b.isSpecialMode) return null;
  const path =
    b.status === "deleted"
      ? (b.renameFrom ?? b.minusPath ?? b.headerOldPath ?? b.headerNewPath)
      : (b.renameTo ?? b.plusPath ?? b.headerNewPath ?? b.headerOldPath);
  if (!path) return null;
  const oldPath =
    b.status === "renamed" ? (b.renameFrom ?? b.minusPath ?? b.headerOldPath) : undefined;
  return {
    path,
    status: b.status,
    ...(oldPath !== undefined && oldPath.length > 0 ? { oldPath } : {}),
    added: b.added,
    removed: b.removed,
    hunks: b.hunks,
  };
}

function isSpecialGitMode(mode: string): boolean {
  return mode === "120000" || mode === "160000";
}

export function parseGitDiff(rawDiff: string): DiffFileValue[] {
  if (rawDiff.length === 0) return [];
  const lines = rawDiff.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  const out: DiffFileValue[] = [];
  let cur: BuildingDiffFile | null = null;

  const flush = () => {
    if (!cur) return;
    const finalized = finalizeGitDiffFile(cur);
    if (finalized) out.push(finalized);
    cur = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (i === lines.length - 1 && line === "") break;
    if (line.startsWith("diff --git ")) {
      flush();
      const hp = parseDiffGitHeader(line.slice("diff --git ".length));
      cur = {
        status: "modified",
        headerOldPath: hp?.oldPath,
        headerNewPath: hp?.newPath,
        minusPath: undefined,
        plusPath: undefined,
        renameFrom: undefined,
        renameTo: undefined,
        isBinary: false,
        isSpecialMode: false,
        hunks: [],
        currentHunk: null,
        added: 0,
        removed: 0,
      };
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("@@ ")) {
      cur.currentHunk = { header: line, lines: [] };
      cur.hunks.push(cur.currentHunk);
      continue;
    }
    if (cur.currentHunk) {
      if (line.startsWith("+")) {
        cur.currentHunk.lines.push({ op: "+", text: line.slice(1) });
        cur.added++;
      } else if (line.startsWith("-")) {
        cur.currentHunk.lines.push({ op: "-", text: line.slice(1) });
        cur.removed++;
      } else if (line.startsWith(" ")) {
        cur.currentHunk.lines.push({ op: " ", text: line.slice(1) });
      }
      continue;
    }
    if (line.startsWith("new file mode ")) {
      cur.status = "added";
      if (isSpecialGitMode(line.slice("new file mode ".length).trim())) cur.isSpecialMode = true;
    } else if (line.startsWith("deleted file mode ")) {
      cur.status = "deleted";
      if (isSpecialGitMode(line.slice("deleted file mode ".length).trim())) cur.isSpecialMode = true;
    } else if (line.startsWith("old mode ") || line.startsWith("new mode ")) {
      const mode = line.slice(line.lastIndexOf(" ") + 1).trim();
      if (isSpecialGitMode(mode)) cur.isSpecialMode = true;
    } else if (line.startsWith("index ")) {
      const lastSpace = line.lastIndexOf(" ");
      if (lastSpace > 6 && isSpecialGitMode(line.slice(lastSpace + 1).trim())) cur.isSpecialMode = true;
    } else if (line.startsWith("rename from ")) {
      cur.status = "renamed";
      cur.renameFrom = unquoteGitPath(line.slice("rename from ".length));
    } else if (line.startsWith("rename to ")) {
      cur.status = "renamed";
      cur.renameTo = unquoteGitPath(line.slice("rename to ".length));
    } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      cur.isBinary = true;
    } else if (line.startsWith("--- ")) {
      const raw = line.slice(4);
      if (raw !== "/dev/null") cur.minusPath = stripPrefix(unquoteGitPath(raw), "a/");
    } else if (line.startsWith("+++ ")) {
      const raw = line.slice(4);
      if (raw !== "/dev/null") cur.plusPath = stripPrefix(unquoteGitPath(raw), "b/");
    }
  }
  flush();
  return out;
}
