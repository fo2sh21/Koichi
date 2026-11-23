import { lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  containedIn,
  deriveValidate,
  isSecretPath,
  resolveInAllowedRoots,
  rootRealOf,
  type ResolvedTarget,
  type ToolContext,
  type ToolDef,
} from "./contracts.ts";
import {
  foldList,
  foldNote,
  isLinkLike,
  isSkippedDirName,
  matchesGlob,
  relativeForward,
} from "./search_common.ts";

export const listDirInputSchema = z.strictObject({
  path: z.string().optional(),
  glob: z.string().min(1).optional(),
  depth: z.number().int().min(1).max(10).optional(),
});

export interface ListDirEntry {
  path: string;
  type: "file" | "dir" | "symlink";
  size?: number;
}

export interface ListDirOutput {
  entries: ListDirEntry[];
  truncated: boolean;
}

export const MAX_LIST_ENTRIES = 2000;

interface CheckedList {
  abs: string;
  matchedRootReal: string;
  projectRootReal: string;
  subpath: string;
  glob?: string;
  depth: number;
}

function readListArgs(args: unknown): Omit<CheckedList, "abs" | "matchedRootReal" | "projectRootReal"> | { reason: string } {
  if (typeof args !== "object" || args === null) return { reason: "args must be an object" };
  const rec = args as Record<string, unknown>;
  const subpath = rec.path === undefined || rec.path === "" ? "." : rec.path;
  if (typeof subpath !== "string" || subpath.length === 0) return { reason: "path must be a non-empty string" };
  const depth = rec.depth === undefined ? 1 : rec.depth;
  if (typeof depth !== "number" || !Number.isInteger(depth) || depth < 1 || depth > 10) {
    return { reason: "depth must be an integer between 1 and 10" };
  }
  if (rec.glob !== undefined && typeof rec.glob !== "string") return { reason: "glob must be a string" };
  return { subpath, glob: rec.glob as string | undefined, depth };
}

export function checkListDirPath(
  args: unknown,
  projectRoot: string,
  opts?: { allowedRoots?: readonly string[]; stateDir?: string; harnessRoot?: string; autoTier?: boolean },
): (ResolvedTarget & { matchedRootReal: string; inProjectRoot: boolean; checked: CheckedList; autoRoot?: string }) | { reason: string } {
  const parsed = readListArgs(args);
  if ("reason" in parsed) return parsed;
  const r = resolveInAllowedRoots(projectRoot, opts?.allowedRoots ?? [], parsed.subpath, opts?.autoTier === true ? { autoTier: true } : undefined);
  if (r.status === "escape") return { reason: `path escapes project root: ${parsed.subpath}` };
  if (r.status === "unreadable") return { reason: `path unreachable: ${parsed.subpath} (${r.detail})` };
  if (r.status === "missing") return { reason: `path not found: ${parsed.subpath}` };
  const targetAbs = r.abs;
  let lst;
  try {
    lst = lstatSync(targetAbs);
  } catch {
    return { reason: `path not found: ${parsed.subpath}` };
  }
  if (lst.isSymbolicLink()) return { reason: `symlink path refused: ${parsed.subpath}` };
  let st;
  try {
    st = statSync(targetAbs);
  } catch {
    return { reason: `path not found: ${parsed.subpath}` };
  }
  if (!st.isDirectory()) return { reason: `list path is not a directory: ${parsed.subpath}` };
  const rootReal = rootRealOf(projectRoot) ?? projectRoot;
  return {
    abs: targetAbs,
    size: 0,
    exists: true,
    effectiveEffectClass: "read",
    matchedRootReal: r.matchedRootReal,
    inProjectRoot: r.inProjectRoot,
    ...(r.autoRoot ? { autoRoot: r.autoRoot } : {}),
    checked: {
      abs: targetAbs,
      matchedRootReal: r.matchedRootReal,
      projectRootReal: rootReal,
      subpath: parsed.subpath,
      glob: parsed.glob,
      depth: parsed.depth,
    },
  };
}

export function runTsListDir(
  checked: CheckedList,
  opts?: { stateDir?: string; harnessRoot?: string },
): { entries: ListDirEntry[]; truncated: boolean } {
  const baseForRel = containedIn(checked.projectRootReal, checked.abs) ? checked.projectRootReal : checked.matchedRootReal;
  const entries: ListDirEntry[] = [];
  let truncated = false;
  const stack: { dir: string; depth: number }[] = [{ dir: checked.abs, depth: 1 }];
  outer: while (stack.length > 0) {
    const { dir, depth } = stack.pop()!;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      const full = join(dir, name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      const isLink = isLinkLike(full, lst);
      const isDir = !isLink && lst.isDirectory();
      if (isDir && isSkippedDirName(name)) continue;
      if (isSecretPath(full, opts?.stateDir)) continue;
      const rel = relativeForward(full, baseForRel);
      if (checked.glob && !matchesGlob(rel, checked.glob)) {
        if (isDir && !isLink && depth < checked.depth) stack.push({ dir: full, depth: depth + 1 });
        continue;
      }
      if (entries.length >= MAX_LIST_ENTRIES) {
        truncated = true;
        break outer;
      }
      if (isLink) {
        entries.push({ path: rel, type: "symlink" });
      } else if (isDir) {
        entries.push({ path: rel, type: "dir" });
        if (depth < checked.depth) stack.push({ dir: full, depth: depth + 1 });
      } else if (lst.isFile()) {
        entries.push({ path: rel, type: "file", size: lst.size });
      }
    }
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { entries, truncated };
}

export function foldListDir(result: unknown, maxChars: number): unknown {
  if (typeof result !== "object" || result === null) return result;
  const rec = result as Record<string, unknown> & { entries?: ListDirEntry[]; truncated?: boolean };
  if (!Array.isArray(rec.entries)) return result;
  const { kept, omitted } = foldList(rec.entries, maxChars);
  return {
    ...rec,
    entries: kept,
    truncated: rec.truncated === true || omitted > 0,
    ...(omitted > 0 ? { note: foldNote("entries", omitted) } : {}),
  };
}

export const listDirTool: ToolDef = {
  name: "list_dir",
  version: "1.0.0",
  description: "List directory entries under the project workspace, with depth, glob, and cap.",
  inputSchema: listDirInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  reversibility: "reversible",
  paths: ["path"],
  validate: deriveValidate(listDirInputSchema, (args, projectRoot) => {
    const r = checkListDirPath(args, projectRoot);
    return "reason" in r ? r.reason : null;
  }),
  resolve: (args, projectRoot, opts) => checkListDirPath(args, projectRoot, opts),
  run: (args, ctx: ToolContext): ListDirOutput => {
    const checkedRes = checkListDirPath(args, ctx.projectRoot, {
      allowedRoots: ctx.allowedRoots,
      stateDir: ctx.stateDir,
      harnessRoot: ctx.harnessRoot,
    });
    if ("reason" in checkedRes) throw new Error(checkedRes.reason);
    return runTsListDir(checkedRes.checked, { stateDir: ctx.stateDir, harnessRoot: ctx.harnessRoot });
  },
  fold: (result, maxChars) => foldListDir(result, maxChars),
};
