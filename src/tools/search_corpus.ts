import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { APP_DIR, LEGACY_APP_DIRS } from "../core/app-name.ts";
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
import { resolveExecutable } from "./run_cmd/resolve-exe.ts";
import {
  fileHasBinaryHead,
  foldArrayResult,
  hasBinaryHead,
  isLinkLike,
  isSkippedDirName,
  isSkippedSearchFile,
  matchesGlob,
  MAX_SEARCH_FILE_BYTES,
  MAX_SEARCH_SCAN_BYTES,
  oversizeNote,
  relativeForward,
  toForwardSlash,
} from "./search_common.ts";

export const searchCorpusInputSchema = z.strictObject({
  pattern: z.string().min(1).max(2000),
  path: z.string().optional(),
  glob: z.string().min(1).optional(),
  regex: z
    .boolean()
    .optional()
    .describe("Treat pattern as a regular expression (defaults to false: literal search; set regex: true for regex syntax)."),
  caseSensitive: z.boolean().optional(),
  maxMatches: z.number().int().min(1).max(2000).optional(),
});

export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

export interface SearchCorpusOutput {
  matches: SearchMatch[];
  truncated: boolean;
  engine: "rg" | "ts";
  note?: string;
}

interface CheckedSearch {
  abs: string;
  matchedRootReal: string;
  projectRootReal: string;
  pattern: string;
  subpath: string;
  glob?: string;
  file?: string;
  regex: boolean;
  caseSensitive: boolean;
  maxMatches: number;
}

interface ParsedSearchArgs {
  pattern: string;
  subpath: string;
  glob?: string;
  regex: boolean;
  caseSensitive: boolean;
  maxMatches: number;
}

function readArgs(args: unknown): ParsedSearchArgs | { reason: string } {
  if (typeof args !== "object" || args === null) return { reason: "args must be an object" };
  const rec = args as Record<string, unknown>;
  const pattern = rec.pattern;
  if (typeof pattern !== "string" || pattern.length === 0) return { reason: "pattern must be a non-empty string" };
  const subpath = rec.path === undefined || rec.path === "" ? "." : rec.path;
  if (typeof subpath !== "string" || subpath.length === 0) return { reason: "path must be a non-empty string" };
  const maxMatches = rec.maxMatches === undefined ? 200 : rec.maxMatches;
  if (typeof maxMatches !== "number" || !Number.isInteger(maxMatches) || maxMatches < 1 || maxMatches > 2000) {
    return { reason: "maxMatches must be an integer between 1 and 2000" };
  }
  if (rec.glob !== undefined && typeof rec.glob !== "string") return { reason: "glob must be a string" };
  if (rec.regex === true) {
    try {
      new RegExp(pattern);
    } catch {
      return { reason: `invalid regex pattern: ${pattern}` };
    }
  }
  return {
    pattern,
    subpath,
    glob: rec.glob as string | undefined,
    regex: rec.regex === true,
    caseSensitive: rec.caseSensitive === true,
    maxMatches,
  };
}

export function checkSearchCorpusPath(
  args: unknown,
  projectRoot: string,
  opts?: { allowedRoots?: readonly string[]; stateDir?: string; harnessRoot?: string; autoTier?: boolean; refusedSkillFile?: (abs: string) => string | null },
): (ResolvedTarget & { matchedRootReal: string; inProjectRoot: boolean; checked: CheckedSearch; autoRoot?: string }) | { reason: string } {
  const parsed = readArgs(args);
  if ("reason" in parsed) return parsed;
  const r = resolveInAllowedRoots(projectRoot, opts?.allowedRoots ?? [], parsed.subpath, opts?.autoTier === true ? { autoTier: true } : undefined);
  if (r.status === "escape") return { reason: `path escapes project root: ${parsed.subpath}` };
  if (r.status === "unreadable") return { reason: `path unreachable: ${parsed.subpath} (${r.detail})` };
  const targetAbs = r.status === "ok" ? r.abs : r.candidateAbs;
  if (isSecretPath(targetAbs, opts?.stateDir)) return { reason: "secret path refused" };
  if (r.status === "missing") return { reason: `path not found: ${parsed.subpath}` };
  let st;
  try {
    st = statSync(targetAbs);
  } catch {
    return { reason: `path not found: ${parsed.subpath}` };
  }
  if (!st.isDirectory() && !st.isFile()) return { reason: `search path is not a file or directory: ${parsed.subpath}` };
  if (st.isFile()) {
    const refusedSkill = opts?.refusedSkillFile?.(targetAbs);
    if (refusedSkill) return { reason: refusedSkill };
  }
  const file = st.isFile() ? basename(targetAbs) : undefined;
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
      abs: file === undefined ? targetAbs : dirname(targetAbs),
      ...(file === undefined ? {} : { file }),
      matchedRootReal: r.matchedRootReal,
      projectRootReal: rootReal,
      pattern: parsed.pattern,
      subpath: parsed.subpath,
      glob: parsed.glob,
      regex: parsed.regex,
      caseSensitive: parsed.caseSensitive,
      maxMatches: parsed.maxMatches,
    },
  };
}

export function parseRgJson(text: string): SearchMatch[] {
  const out: SearchMatch[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof obj !== "object" || obj === null) continue;
    const rec = obj as Record<string, unknown>;
    if (rec.type !== "match") continue;
    const data = rec.data as Record<string, unknown> | undefined;
    const pathObj = data?.path as Record<string, unknown> | undefined;
    const linesObj = data?.lines as Record<string, unknown> | undefined;
    const rawPath = pathObj?.text;
    const rawText = linesObj?.text;
    const lineNumber = data?.line_number;
    if (typeof rawPath !== "string" || typeof rawText !== "string" || typeof lineNumber !== "number") continue;
    const text = rawText.replace(/\r?\n$/, "").trim().slice(0, 300);
    out.push({ path: toForwardSlash(rawPath), line: lineNumber, text });
  }
  return out;
}

function rgExcludeGlobs(): string[] {
  return [".git", "node_modules", APP_DIR, ...LEGACY_APP_DIRS].map((d) => `!${d}/**`);
}

export function buildRgArgs(checked: Pick<CheckedSearch, "pattern" | "glob" | "regex" | "caseSensitive" | "file"> & { maxMatches?: number }): string[] {
  const args = ["--json", "--no-config", "--no-ignore", "--hidden"];
  if (checked.maxMatches !== undefined) args.push("--max-count", String(checked.maxMatches + 1));
  if (!checked.regex) args.push("--fixed-strings");
  if (!checked.caseSensitive) args.push("-i");
  for (const g of rgExcludeGlobs()) args.push("-g", g);
  if (checked.glob) args.push("-g", checked.glob);
  args.push("-e", checked.pattern, "--", checked.file ?? ".");
  return args;
}

const RG_TIMEOUT_MS = 60_000;

function tryRgSearch(rootAbs: string, projectRoot: string, checked: CheckedSearch): SearchMatch[] | null {
  const resolved = resolveExecutable("rg", { projectRoot, env: process.env as Record<string, string | undefined> });
  if (resolved.kind !== "file") return null;
  let stdout: string;
  try {
    const spawned = spawnSync(resolved.path, buildRgArgs(checked), {
      cwd: rootAbs,
      shell: false,
      windowsHide: true,
      encoding: "utf8",
      maxBuffer: 16_777_216,
      timeout: RG_TIMEOUT_MS,
    });
    if (spawned.error || (spawned.status !== 0 && spawned.status !== 1)) return null;
    stdout = typeof spawned.stdout === "string" ? spawned.stdout : "";
  } catch {
    return null;
  }
  return parseRgJson(stdout);
}

interface CompiledPattern {
  regex: boolean;
  literal: string;
  literalLower: string;
  re: RegExp | null;
}

function compilePattern(pattern: string, regex: boolean, caseSensitive: boolean): CompiledPattern {
  if (!regex) return { regex: false, literal: pattern, literalLower: pattern.toLowerCase(), re: null };
  return { regex: true, literal: pattern, literalLower: pattern, re: new RegExp(pattern, caseSensitive ? "" : "i") };
}

function lineMatches(line: string, lineLower: string, compiled: CompiledPattern, caseSensitive: boolean): boolean {
  if (!compiled.regex) {
    return caseSensitive ? line.includes(compiled.literal) : lineLower.includes(compiled.literalLower);
  }
  compiled.re!.lastIndex = 0;
  return compiled.re!.test(line);
}

const REGEX_META = /[|*?+^$\\[\]()]|\{\d+(?:,\d*)?\}/;

function finalizeMatches(
  matches: SearchMatch[],
  checked: Pick<CheckedSearch, "maxMatches" | "pattern" | "regex">,
  extraTruncated: boolean,
  engine: "rg" | "ts",
  oversize: readonly string[] = [],
): SearchCorpusOutput {
  matches.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line));
  const truncated = matches.length > checked.maxMatches || extraTruncated || oversize.length > 0;
  const literal = matches.length === 0 && !checked.regex && REGEX_META.test(checked.pattern);
  const note = [
    ...(literal ? ["Pattern was searched literally (default); set regex: true to enable regex syntax."] : []),
    ...(oversize.length > 0 ? [oversizeNote(oversize)] : []),
  ].join(" ");
  return { matches: matches.slice(0, checked.maxMatches), truncated, engine, ...(note ? { note } : {}) };
}

export function runTsSearch(
  checked: CheckedSearch,
  opts?: { stateDir?: string; harnessRoot?: string; refusedSkillFile?: (abs: string) => string | null },
): { matches: SearchMatch[]; byteCapHit: boolean; oversize: string[] } {
  const compiled = compilePattern(checked.pattern, checked.regex, checked.caseSensitive);
  const matches: SearchMatch[] = [];
  const oversize: string[] = [];
  let scannedBytes = 0;
  let byteCapHit = false;
  const stack: string[] = [checked.abs];
  const projectBase = checked.projectRootReal;
  const searchBase = checked.matchedRootReal;
  const baseForRel = containedIn(projectBase, checked.abs) ? projectBase : searchBase;
  outer: while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const names = (checked.file === undefined ? entries : entries.filter((e) => e.name === checked.file)).map((e) => e.name).sort();
    for (const name of names) {
      const full = join(dir, name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      if (isLinkLike(full, lst)) continue;
      if (lst.isDirectory()) {
        if (isSkippedDirName(name)) continue;
        if (isSecretPath(full, opts?.stateDir)) continue;
        stack.push(full);
        continue;
      }
      if (!lst.isFile() || lst.nlink > 1) continue;
      if (isSkippedSearchFile(full, opts)) continue;
      let size: number;
      try {
        size = statSync(full).size;
      } catch {
        continue;
      }
      let buf: Buffer;
      try {
        if (size > MAX_SEARCH_FILE_BYTES) {
          const big = relativeForward(full, baseForRel);
          if ((!checked.glob || matchesGlob(big, checked.glob)) && !fileHasBinaryHead(full)) oversize.push(big);
          continue;
        }
        buf = readFileSync(full);
      } catch {
        continue;
      }
      if (hasBinaryHead(buf)) continue;
      scannedBytes += buf.byteLength;
      if (scannedBytes > MAX_SEARCH_SCAN_BYTES) {
        byteCapHit = true;
        break outer;
      }
      const rel = relativeForward(full, baseForRel);
      if (checked.glob && !matchesGlob(rel, checked.glob)) continue;
      const text = buf.toString("utf8");
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const raw = lines[i]!.replace(/\r$/, "");
        const hit = lineMatches(raw, raw.toLowerCase(), compiled, checked.caseSensitive);
        if (hit) matches.push({ path: rel, line: i + 1, text: raw.trim().slice(0, 300) });
      }
    }
  }
  return { matches, byteCapHit, oversize };
}

function filterRgMatches(
  raw: SearchMatch[],
  checked: CheckedSearch,
  opts?: { stateDir?: string; harnessRoot?: string; refusedSkillFile?: (abs: string) => string | null },
): SearchMatch[] {
  const out: SearchMatch[] = [];
  const projectBase = checked.projectRootReal;
  const baseForRel = containedIn(projectBase, checked.abs) ? projectBase : checked.matchedRootReal;
  const relOf = (path: string): string | null => {
    const abs = join(checked.abs, ...path.split("/"));
    try {
      const lst = lstatSync(abs);
      if (isLinkLike(abs, lst) || !lst.isFile() || lst.nlink > 1) return null;
      if (isSkippedSearchFile(abs, opts) || fileHasBinaryHead(abs)) return null;
    } catch {
      return null;
    }
    const rel = relativeForward(abs, baseForRel);
    return checked.glob && !matchesGlob(rel, checked.glob) ? null : rel;
  };
  const rels = new Map<string, string | null>();
  for (const m of raw) {
    if (!rels.has(m.path)) rels.set(m.path, relOf(m.path));
    const rel = rels.get(m.path);
    if (rel) out.push({ path: rel, line: m.line, text: m.text });
  }
  return out;
}

export function foldSearchCorpus(result: unknown, maxChars: number): unknown {
  if (typeof result !== "object" || result === null) return result;
  const rec = result as Record<string, unknown> & { matches?: SearchMatch[] };
  if (!Array.isArray(rec.matches)) return result;
  return foldArrayResult(rec, "matches", "matches", rec.matches, maxChars);
}

export const searchCorpusTool: ToolDef = {
  name: "search_corpus",
  version: "1.0.0",
  description: "Search workspace text for a literal or regex pattern, returning path, line, and text.",
  inputSchema: searchCorpusInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  reversibility: "reversible",
  paths: ["path"],
  validate: deriveValidate(searchCorpusInputSchema, (args, projectRoot) => {
    const r = checkSearchCorpusPath(args, projectRoot);
    return "reason" in r ? r.reason : null;
  }),
  resolve: (args, projectRoot, opts) => checkSearchCorpusPath(args, projectRoot, opts),
  run: (args, ctx: ToolContext): SearchCorpusOutput => {
    const checkedRes = checkSearchCorpusPath(args, ctx.projectRoot, {
      allowedRoots: ctx.allowedRoots,
      stateDir: ctx.stateDir,
      harnessRoot: ctx.harnessRoot,
      refusedSkillFile: ctx.refusedSkillFile,
    });
    if ("reason" in checkedRes) throw new Error(checkedRes.reason);
    const checked = checkedRes.checked;
    const rgRaw = tryRgSearch(checked.abs, ctx.projectRoot, checked);
    if (rgRaw !== null) {
      const filtered = filterRgMatches(rgRaw, checked, { stateDir: ctx.stateDir, harnessRoot: ctx.harnessRoot, refusedSkillFile: ctx.refusedSkillFile });
      return finalizeMatches(filtered, checked, false, "rg");
    }
    const ts = runTsSearch(checked, { stateDir: ctx.stateDir, harnessRoot: ctx.harnessRoot, refusedSkillFile: ctx.refusedSkillFile });
    return finalizeMatches(ts.matches, checked, ts.byteCapHit, "ts", ts.oversize);
  },
  fold: (result, maxChars) => foldSearchCorpus(result, maxChars),
};
