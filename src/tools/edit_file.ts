import { z } from "zod";
import { readFileSync } from "node:fs";
import { deriveValidate, type ResolvedTarget, type ToolDef } from "./contracts.ts";
import { sha256Hex } from "../core/state-dir.ts";
import { checkWritePath, MAX_WRITE_BYTES, writeFileTool, type WriteFileOutput } from "./write_file.ts";
import { astBreaksSyntax } from "./ast-gate.ts";
import { editDiff } from "./edit-diff.ts";
import { planCascadeEdit } from "./edit-cascade.ts";
import { planCascadeAstEdit } from "./edit-cascade-ast.ts";

export const editFileInputSchema = z.strictObject({
  path: z.string().min(1),
  old_string: z.string(),
  new_string: z.string(),
  replace_all: z.boolean().optional(),
});

export interface EditFileOutput extends WriteFileOutput {
  replacements: number;
  matchStage: 1 | 2 | 3 | 4 | 5;
  diff?: string;
}

export function checkEditPath(
  args: unknown,
  projectRoot: string,
  opts?: { allowedRoots?: readonly string[]; stateDir?: string; harnessRoot?: string; autoTier?: boolean },
): (ResolvedTarget & { matchedRootReal: string; inProjectRoot: boolean; autoRoot?: string }) | { reason: string } {
  if (typeof args !== "object" || args === null) return { reason: "args must be an object" };
  const p = (args as Record<string, unknown>).path;
  if (typeof p !== "string" || p.length === 0) return { reason: "path must be a non-empty string" };
  const r = checkWritePath({ path: p, content: "" }, projectRoot, opts);
  if ("reason" in r) return r;
  if (!r.exists) return { reason: `path not found: ${p}` };
  return r;
}

const isPad = (ch: string): boolean => ch === " " || ch === "\t";

function normalizeWithMap(text: string): { norm: string; map: number[] } {
  const chars: string[] = [];
  const map: number[] = [];
  let i = 0;
  while (i < text.length) {
    let j = i;
    while (j < text.length && text[j] !== "\n" && text[j] !== "\r") j += 1;
    let k = j;
    while (k > i && isPad(text[k - 1] as string)) k -= 1;
    for (let t = i; t < k; t += 1) {
      chars.push(text[t] as string);
      map.push(t);
    }
    if (j < text.length) {
      chars.push("\n");
      map.push(j);
      i = text[j] === "\r" && text[j + 1] === "\n" ? j + 2 : j + 1;
    } else {
      i = j;
    }
  }
  return { norm: chars.join(""), map };
}

const normalizeText = (text: string): string => normalizeWithMap(text).norm;

interface EditPlan {
  after: string;
  replacements: number;
  matchStage: 1 | 2 | 3 | 4 | 5;
}

function spanEnd(map: number[], text: string, normEnd: number): number {
  let end = map[normEnd - 1] as number;
  end += 1;
  if (text[end - 1] === "\r" && text[end] === "\n") end += 1;
  return end;
}

async function planEdit(
  argsPath: string,
  before: string,
  oldString: string,
  newString: string,
  replaceAll: boolean,
  editPolicy?: "exact" | "cascade",
): Promise<EditPlan> {
  if (oldString.length === 0) throw new Error("old_string must be a non-empty string");
  if (oldString === newString) throw new Error("old_string and new_string must differ");
  const exactParts = before.split(oldString);
  const exactCount = exactParts.length - 1;
  if (exactCount > 0) {
    if (exactCount > 1 && !replaceAll) {
      throw new Error(`old_string matches ${exactCount} regions; pass replace_all to replace all`);
    }
    return { after: exactParts.join(newString), replacements: exactCount, matchStage: 1 };
  }
  const { norm: normHay, map } = normalizeWithMap(before);
  const normNeedle = normalizeText(oldString);
  const spans: Array<{ start: number; end: number }> = [];
  if (normNeedle.length > 0) {
    let from = 0;
    for (;;) {
      const at = normHay.indexOf(normNeedle, from);
      if (at < 0) break;
      spans.push({ start: map[at] as number, end: spanEnd(map, before, at + normNeedle.length) });
      from = at + normNeedle.length;
    }
  }
  if (spans.length > 1 && !replaceAll) {
    throw new Error(`old_string matches ${spans.length} regions; pass replace_all to replace all`);
  }
  if (spans.length > 0) {
    const replacement = before.includes("\r\n") ? newString.replace(/\r?\n/g, "\r\n") : newString;
    let after = before;
    for (let s = spans.length - 1; s >= 0; s -= 1) {
      const span = spans[s] as { start: number; end: number };
      after = after.slice(0, span.start) + replacement + after.slice(span.end);
    }
    return { after, replacements: spans.length, matchStage: 2 };
  }
  if (editPolicy === "cascade") {
    const cascade =
      planCascadeEdit(before, oldString, newString) ??
      (await planCascadeAstEdit(argsPath, before, oldString, newString, { normalizeWithMap, spanEnd }));
    if (cascade !== null) return cascade;
  }
  throw new Error(`no match for old_string; ${closestRegion(before, normNeedle)}`);
}

function closestRegion(before: string, normNeedle: string): string {
  const beforeLines = before.split(/\r\n|\n/);
  const needleLines = normNeedle.split("\n").map((line) => line.trimEnd());
  const normBeforeLines = beforeLines.map((line) => line.replace(/[ \t]+$/, ""));
  const width = needleLines.length;
  let bestStart = 0;
  let bestScore = -1;
  for (let s = 0; s < beforeLines.length; s += 1) {
    let score = 0;
    for (let k = 0; k < width; k += 1) {
      if (s + k < normBeforeLines.length && normBeforeLines[s + k] === needleLines[k]) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestStart = s;
    }
  }
  const endLine = Math.min(beforeLines.length, bestStart + Math.max(width, 1));
  const snippet = beforeLines
    .slice(bestStart, Math.min(beforeLines.length, bestStart + 3))
    .map((line) => (line.length > 80 ? `${line.slice(0, 80)}...` : line))
    .join(" | ");
  const first = bestStart + 1;
  const last = endLine;
  const where = last > first ? `lines ${first}-${last}` : `line ${first}`;
  return `closest match at ${where}: ${snippet}`;
}

export const editFileTool: ToolDef = {
  name: "edit_file",
  version: "1.0.0",
  description: "Replace a uniquely-matching region of a UTF-8 text file.",
  inputSchema: editFileInputSchema,
  schemaVersion: 1,
  tier: "write",
  effectClass: "file_write",
  reversibility: "reversible",
  paths: ["path"],
  autoGrant: true,
  validate: deriveValidate(editFileInputSchema, (args) => {
    if (typeof args !== "object" || args === null) return null;
    const rec = args as Record<string, unknown>;
    if (typeof rec.old_string !== "string" || rec.old_string.length === 0) return "old_string must be a non-empty string";
    if (rec.old_string === rec.new_string) return "old_string and new_string must differ";
    return null;
  }),
  resolve: (args, projectRoot, opts) => checkEditPath(args, projectRoot, opts),
  run: async (args, ctx): Promise<EditFileOutput> => {
    const checked = checkEditPath(args, ctx.projectRoot, {
      allowedRoots: ctx.allowedRoots,
      stateDir: ctx.stateDir,
      harnessRoot: ctx.harnessRoot,
    });
    if ("reason" in checked) throw new Error(checked.reason);
    const rec = args as { path: string; old_string: string; new_string: string; replace_all?: boolean };
    const raw = readFileSync(checked.abs);
    if (raw.byteLength > MAX_WRITE_BYTES) {
      throw new Error(`file exceeds max edit cap (${raw.byteLength}B > ${MAX_WRITE_BYTES}B)`);
    }
    if (raw.includes(0)) throw new Error("binary file refused in edit_file: NUL byte detected");
    const before = raw.toString("utf8");
    const preSha256 = sha256Hex(raw);
    const plan = await planEdit(rec.path, before, rec.old_string, rec.new_string, rec.replace_all ?? false, ctx.editPolicy);
    const astReason = await astBreaksSyntax(rec.path, before, plan.after);
    if (astReason) throw new Error(astReason);
    const out = writeFileTool.run(
      { path: rec.path, content: plan.after, expectedSha256: preSha256 },
      ctx,
    ) as WriteFileOutput;
    const diff = editDiff(before, plan.after);
    return { ...out, replacements: plan.replacements, matchStage: plan.matchStage, ...(diff !== undefined ? { diff } : {}) };
  },
};
