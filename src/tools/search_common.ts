import { closeSync, openSync, readSync, realpathSync } from "node:fs";
import { RE2JS } from "re2js";
import { APP_DIR, LEGACY_APP_DIRS } from "../core/app-name.ts";
import { containedIn, isSecretPath, norm } from "./contracts.ts";

export const MAX_SEARCH_FILE_BYTES = 2_097_152;
export const MAX_SEARCH_SCAN_BYTES = 67_108_864;

export const SKIPPED_DIR_NAMES: ReadonlySet<string> = new Set(
  [".git", "node_modules", APP_DIR, ...LEGACY_APP_DIRS].map((s) => s.toLowerCase()),
);

export function isSkippedDirName(name: string): boolean {
  return SKIPPED_DIR_NAMES.has(name.toLowerCase());
}

export function isSkippedSearchFile(
  abs: string,
  opts?: { stateDir?: string; harnessRoot?: string; refusedSkillFile?: (abs: string) => string | null },
): boolean {
  if (isSecretPath(abs, opts?.stateDir)) return true;
  return Boolean(opts?.refusedSkillFile?.(abs));
}

export function hasBinaryHead(buf: Buffer): boolean {
  return buf.subarray(0, 8192).includes(0);
}

export function fileHasBinaryHead(abs: string): boolean {
  const fd = openSync(abs, "r");
  try {
    const head = Buffer.alloc(8192);
    return hasBinaryHead(head.subarray(0, readSync(fd, head, 0, head.length, 0)));
  } finally {
    closeSync(fd);
  }
}

export function oversizeNote(paths: readonly string[]): string {
  const more = paths.length > 5 ? ` (+${paths.length - 5} more)` : "";
  return `Not searched, over ${MAX_SEARCH_FILE_BYTES / 1_048_576} MiB: ${paths.slice(0, 5).join(", ")}${more}.`;
}

export function toForwardSlash(p: string): string {
  return p.replace(/\\/g, "/");
}

export function relativeForward(abs: string, baseReal: string): string {
  if (containedIn(baseReal, abs) && norm(abs) !== norm(baseReal)) {
    return toForwardSlash(abs.slice(baseReal.length).replace(/^[/\\]+/, ""));
  }
  return toForwardSlash(abs);
}

export function isLinkLike(full: string, lst: { isSymbolicLink(): boolean; isDirectory(): boolean }): boolean {
  if (lst.isSymbolicLink()) return true;
  if (!lst.isDirectory()) return false;
  try {
    return norm(realpathSync.native(full)) !== norm(full);
  } catch {
    return true;
  }
}

export function globToRegExp(glob: string): RE2JS {
  let re = "^";
  let i = 0;
  while (i < glob.length) {
    const c = glob[i];
    if (c === "*") {
      let j = i;
      while (glob[j] === "*") j++;
      const stars = j - i;
      i = j;
      if (stars >= 2) {
        if (glob[i] === "/") {
          i++;
          re += "(.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
      continue;
    }
    if (c === "?") {
      re += "[^/]";
      i++;
      continue;
    }
    if ("\\^$.|+()[]{}".includes(c!)) re += "\\" + c;
    else re += c;
    i++;
  }
  return RE2JS.compile(re + "$");
}

const compiledGlobs = new Map<string, RE2JS>();

function compiledGlob(glob: string): RE2JS {
  let found = compiledGlobs.get(glob);
  if (found === undefined) {
    if (compiledGlobs.size >= 100) compiledGlobs.clear();
    found = globToRegExp(glob);
    compiledGlobs.set(glob, found);
  }
  return found;
}

export function matchesGlob(relForwardPath: string, glob: string): boolean {
  const target = glob.includes("/") ? relForwardPath : relForwardPath.slice(relForwardPath.lastIndexOf("/") + 1);
  return compiledGlob(glob).test(target);
}

export function foldList<T>(items: readonly T[], maxChars: number): { kept: T[]; omitted: number } {
  const kept: T[] = [];
  let size = 2;
  for (const item of items) {
    const s = JSON.stringify(item)?.length ?? 0;
    const add = s + (kept.length > 0 ? 1 : 0);
    if (size + add > maxChars) break;
    size += add;
    kept.push(item);
  }
  return { kept, omitted: items.length - kept.length };
}

export function foldNote(kind: string, omitted: number): string {
  return `... [${omitted} more ${kind} not shown] ...`;
}

export function foldArrayResult<T>(
  rec: Record<string, unknown>,
  field: string,
  kind: string,
  items: readonly T[],
  maxChars: number,
): Record<string, unknown> {
  if (JSON.stringify(rec).length <= maxChars) return rec;
  const noteFor = (omitted: number): string => [...(typeof rec.note === "string" ? [rec.note] : []), foldNote(kind, omitted)].join(" ");
  const shell = JSON.stringify({ ...rec, [field]: [], truncated: true, note: noteFor(items.length) }).length;
  const { kept, omitted } = foldList(items, Math.max(0, maxChars - (shell - 2)));
  return {
    ...rec,
    [field]: kept,
    truncated: rec.truncated === true || omitted > 0,
    ...(omitted > 0 ? { note: noteFor(omitted) } : {}),
  };
}
