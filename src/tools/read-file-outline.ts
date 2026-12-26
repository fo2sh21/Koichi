import { join } from "node:path";
import { z } from "zod";
import { relOf } from "../index/eligible.ts";
import { langOf } from "../index/listing.ts";
import { indexServiceFor } from "../index/services.ts";
import { rangeDefinitions, renderDefinition } from "../index/definitions.ts";
import { rangeRelations } from "../index/relations.ts";
import { outlineView, symbolsInRange } from "../index/views.ts";
import { deriveValidate, statRegular, type ToolContext, type ToolDef } from "./contracts.ts";
import { checkReadPath, fitJson, readBounded, readFileTool } from "./read_file.ts";
import { hashFileSync } from "./read-set.ts";
import { seenCovers } from "./seen-reads.ts";

export const OUTLINE_MIN_LINES = 300;
const RANGE_CAP = 4 * 1024 * 1024;
const RESULT_CAP = 65536;

const line = z.number().int().min(1);

export const readFileOutlineInputSchema = z.strictObject({
  path: z.string().min(1),
  start_line: line.optional(),
  end_line: line.optional(),
  full: z.boolean().optional(),
  reread: z.boolean().optional(),
});

type Args = z.infer<typeof readFileOutlineInputSchema>;

function target(args: Args, ctx: ToolContext): { abs: string; size: number; mtimeMs: number } {
  if (ctx.abs) {
    const s = statRegular(ctx.abs);
    if (!s) throw new Error(`file changed or vanished between check and read: ${args.path}`);
    return { abs: ctx.abs, size: s.size, mtimeMs: s.mtimeMs };
  }
  const r = checkReadPath({ path: args.path }, ctx.projectRoot, {
    allowedRoots: ctx.allowedRoots,
    stateDir: ctx.stateDir,
    harnessRoot: ctx.harnessRoot,
    refusedSkillFile: ctx.refusedSkillFile,
    allowedSkillRoots: ctx.allowedSkillRoots,
  });
  if ("reason" in r) throw new Error(r.reason);
  if (r.mtimeMs === undefined) throw new Error(`file changed or vanished between check and read: ${args.path}`);
  return { abs: r.abs, size: r.size, mtimeMs: r.mtimeMs };
}

function rangeRead(args: Args, t: { abs: string; size: number; mtimeMs: number }) {
  const { content, truncated } = readBounded(t.abs, t.size, t.mtimeMs, RANGE_CAP);
  const lines = content.split("\n");
  const total = truncated ? lines.length - 1 : lines.length;
  const from = Math.min(args.start_line ?? 1, Math.max(total, 1));
  const to = Math.min(args.end_line ?? total, total);
  if (to < from) throw new Error(`end_line ${to} is before start_line ${from}`);
  const body = lines.slice(from - 1, to).join("\n");
  const fitted = fitJson(body, RESULT_CAP);
  return { from, to, out: { path: args.path, abs: t.abs, size_at_check: t.size, lines: `${from}-${to} of ${total}${truncated ? "+" : ""}`, truncated: fitted.length < body.length, content: fitted } };
}

async function rangeSymbols(abs: string, ctx: ToolContext, from: number, to: number): Promise<string[]> {
  if (!ctx.stateDir) return [];
  const rel = relOf(ctx.projectRoot, abs);
  if (rel === null || langOf(rel) === undefined) return [];
  return symbolsInRange(indexServiceFor(ctx.projectRoot, ctx.stateDir), rel, from, to);
}

async function rangeFooter(abs: string, ctx: ToolContext, from: number, to: number): Promise<string[]> {
  if (!ctx.stateDir) return [];
  const rel = relOf(ctx.projectRoot, abs);
  if (rel === null || langOf(rel) === undefined) return [];
  return rangeRelations(indexServiceFor(ctx.projectRoot, ctx.stateDir), rel, from, to);
}

async function rangeDefs(abs: string, ctx: ToolContext, from: number, to: number): Promise<string[]> {
  if (!ctx.stateDir) return [];
  const rel = relOf(ctx.projectRoot, abs);
  if (rel === null || langOf(rel) === undefined) return [];
  const svc = indexServiceFor(ctx.projectRoot, ctx.stateDir);
  const defs = await rangeDefinitions(svc, rel, from, to);
  const fresh = defs.filter((d) => {
    if (!ctx.seen) return true;
    const defAbs = join(svc.root, d.path);
    const hash = hashFileSync(defAbs);
    return hash === null || !seenCovers(ctx.seen, defAbs, hash, d.line, d.endLine);
  });
  return fresh.map(renderDefinition);
}

const UNCHANGED_NOTE = "You already have these lines from an earlier read_file in this conversation and the file has not changed since. Use that output, or pass reread: true to get them again.";

function unchanged(args: Args, abs: string, ctx: ToolContext, from: number, to: number, total: string): Record<string, unknown> | null {
  if (!ctx.seen || args.reread === true) return null;
  const hash = hashFileSync(abs);
  if (hash === null || !seenCovers(ctx.seen, abs, hash, from, to)) return null;
  return { path: args.path, unchanged: true, lines: `${from}-${to} of ${total}`, note: UNCHANGED_NOTE };
}

async function outlineOf(abs: string, ctx: ToolContext): Promise<string | null> {
  if (!ctx.stateDir) return null;
  const rel = relOf(ctx.projectRoot, abs);
  if (rel === null || langOf(rel) === undefined) return null;
  const text = await outlineView(indexServiceFor(ctx.projectRoot, ctx.stateDir), rel);
  return text.startsWith(`${rel}  `) ? text : null;
}

const OUTLINE_NOTE = "Outline only. Read a symbol with read_symbol path#Name (or path#Class.method), a range with start_line/end_line, or the whole file with full: true.";
const OUTLINE_NOTE_RANGES = "Outline only. Read the lines you need with start_line/end_line, or the whole file with full: true.";

export function makeReadFileRangeTool(o: { outline: boolean; symbols: boolean; nav?: boolean; relations?: boolean; definitions?: boolean }): ToolDef {
  return {
    ...readFileTool,
    version: "1.1.0",
    description: o.outline
      ? `Read a UTF-8 text file. Source files over ${OUTLINE_MIN_LINES} lines return an outline: pass start_line/end_line for a range, or full: true for the raw file.${o.definitions ? " Outside definitions used are listed under uses." : ""}`
      : "Read a UTF-8 text file, or only lines start_line to end_line of it.",
    inputSchema: readFileOutlineInputSchema,
    validate: deriveValidate(readFileOutlineInputSchema, (args, projectRoot) => {
      const r = checkReadPath(args, projectRoot);
      return "reason" in r ? r.reason : null;
    }),
    run: async (raw, ctx) => {
      const args = raw as Args;
      const t = target(args, ctx);
      if (args.start_line !== undefined || args.end_line !== undefined) {
        const r = rangeRead(args, t);
        const stub = r.out.truncated ? null : unchanged(args, t.abs, ctx, r.from, r.to, r.out.lines.split(" of ")[1]!);
        if (stub) return stub;
        if (!o.symbols) return r.out;
        const symbols = await rangeSymbols(t.abs, ctx, r.from, r.to).catch(() => []);
        const relations = o.relations ? await rangeFooter(t.abs, ctx, r.from, r.to).catch(() => []) : [];
        const uses = o.definitions ? await rangeDefs(t.abs, ctx, r.from, r.to).catch(() => []) : [];
        return { ...r.out, ...(symbols.length > 0 && { symbols }), ...(uses.length > 0 && { uses }), ...(relations.length > 0 && { relations }) };
      }
      const { content, bytesRead, truncated } = readBounded(t.abs, t.size, t.mtimeMs);
      if (!truncated) {
        const n = Math.max(1, content.split("\n").length);
        const stub = unchanged(args, t.abs, ctx, 1, n, String(n));
        if (stub) return stub;
      }
      const plain = { path: args.path, abs: t.abs, size_at_check: t.size, bytes_read: bytesRead, truncated, content };
      if (!o.outline || args.full === true || (!truncated && content.split("\n").length <= OUTLINE_MIN_LINES)) {
        const uses = o.definitions && !truncated ? await rangeDefs(t.abs, ctx, 1, content.split("\n").length).catch(() => []) : [];
        return uses.length > 0 ? { ...plain, uses } : plain;
      }
      const outline = await outlineOf(t.abs, ctx).catch(() => null);
      if (outline === null) return plain;
      return { path: args.path, abs: t.abs, size_at_check: t.size, outline: true, content: `${outline}\n${o.nav === false ? OUTLINE_NOTE_RANGES : OUTLINE_NOTE}` };
    },
  };
}

export const readFileOutlineTool = makeReadFileRangeTool({ outline: true, symbols: true });
