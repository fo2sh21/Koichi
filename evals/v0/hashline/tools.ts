import { z } from "zod";
import { readFileSync } from "node:fs";
import { deriveValidate, type ToolDef } from "../../../src/tools/contracts.ts";
import { checkEditPath } from "../../../src/tools/edit_file.ts";
import { astBreaksSyntax } from "../../../src/tools/ast-gate.ts";
import { sha256Hex } from "../../../src/core/state-dir.ts";
import { readFileTool } from "../../../src/tools/read_file.ts";
import { MAX_WRITE_BYTES, writeFileTool, type WriteFileOutput } from "../../../src/tools/write_file.ts";
import { joinLines, lineHash, parseRef, prefixLines, splitLines } from "./hash.ts";

export const benchReadFileTool: ToolDef = {
  name: "read_file",
  version: "0.0.0-bench",
  description: "Read a UTF-8 text file. Each line is prefixed as <lineNo>:<hash>| before its content.",
  inputSchema: z.strictObject({ path: z.string().min(1) }),
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  reversibility: "reversible",
  paths: ["path"],
  validate: readFileTool.validate,
  resolve: readFileTool.resolve,
  run: (args, ctx) => {
    const out = readFileTool.run(args, ctx) as { content: string } & Record<string, unknown>;
    return { ...out, content: prefixLines(out.content) };
  },
};

const hashEditSchema = z.strictObject({
  path: z.string().min(1),
  edits: z
    .array(
      z.strictObject({
        start: z.string().min(1),
        end: z.string().min(1).optional(),
        content: z.string(),
      }),
    )
    .min(1)
    .max(32),
});

export function applyHashEdits(before: string, edits: { start: string; end?: string; content: string }[]): string {
  const { lines, eol } = splitLines(before);
  const plan = edits.map((e) => {
    const s = parseRef(e.start);
    const t = e.end === undefined ? s : parseRef(e.end);
    if (s.line > lines.length) throw new Error(`hashline_edit: line ${s.line} out of range (file has ${lines.length} lines)`);
    if (t.line > lines.length) throw new Error(`hashline_edit: line ${t.line} out of range (file has ${lines.length} lines)`);
    if (t.line < s.line) throw new Error(`hashline_edit: end ${t.line} is before start ${s.line}`);
    const actualS = lineHash(lines[s.line - 1] as string);
    if (actualS !== s.hash) throw new Error(`hash mismatch at line ${s.line}: expected ${s.hash}, found ${actualS}`);
    const actualT = lineHash(lines[t.line - 1] as string);
    if (actualT !== t.hash) throw new Error(`hash mismatch at line ${t.line}: expected ${t.hash}, found ${actualT}`);
    return { s: s.line, t: t.line, content: e.content };
  });
  const out = [...lines];
  for (const p of [...plan].sort((a, b) => b.s - a.s)) {
    const insert = p.content === "" ? [] : p.content.split(/\r\n|\n/);
    out.splice(p.s - 1, p.t - p.s + 1, ...insert);
  }
  return joinLines(out, eol);
}

export const hashlineEditTool: ToolDef = {
  name: "hashline_edit",
  version: "0.0.0-bench",
  description:
    "Replace line ranges of a UTF-8 text file. Refs look like <lineNo>:<hash> from read_file; a stale hash refuses the edit.",
  inputSchema: hashEditSchema,
  schemaVersion: 1,
  tier: "write",
  effectClass: "file_write",
  reversibility: "reversible",
  paths: ["path"],
  autoGrant: true,
  validate: deriveValidate(hashEditSchema, (args) => {
    if (typeof args !== "object" || args === null) return null;
    for (const e of (args as { edits?: unknown }).edits as { start?: unknown; end?: unknown }[] ?? []) {
      try {
        parseRef(String(e.start));
        if (e.end !== undefined) parseRef(String(e.end));
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    }
    return null;
  }),
  resolve: (args, projectRoot, opts) => checkEditPath(args, projectRoot, opts),
  run: async (args, ctx) => {
    const checked = checkEditPath(args, ctx.projectRoot, {
      allowedRoots: ctx.allowedRoots,
      stateDir: ctx.stateDir,
      harnessRoot: ctx.harnessRoot,
    });
    if ("reason" in checked) throw new Error(checked.reason);
    const rec = args as { path: string; edits: { start: string; end?: string; content: string }[] };
    const raw = readFileSync(checked.abs);
    if (raw.byteLength > MAX_WRITE_BYTES) {
      throw new Error(`file exceeds max edit cap (${raw.byteLength}B > ${MAX_WRITE_BYTES}B)`);
    }
    if (raw.includes(0)) throw new Error("binary file refused in hashline_edit: NUL byte detected");
    const before = raw.toString("utf8");
    const preSha256 = sha256Hex(raw);
    const after = applyHashEdits(before, rec.edits);
    const astReason = await astBreaksSyntax(rec.path, before, after);
    if (astReason) throw new Error(astReason);
    const out = writeFileTool.run({ path: rec.path, content: after, expectedSha256: preSha256 }, ctx) as WriteFileOutput;
    return { ...out, replacements: rec.edits.length };
  },
};
