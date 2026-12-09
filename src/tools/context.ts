import { z } from "zod";
import { chainHistory } from "../context/fold/chain.ts";
import { pageText } from "../context/fold/history.ts";
import { approxTokens, foldRecords, outputRecords, renderFoldVerbatim, renderOutput } from "../context/recall/handles.ts";
import { deriveValidate, type ToolContext, type ToolDef } from "./contracts.ts";

const EXPAND_CAP = 6_000;
const HANDLE = /^(o|f)(\d+)(?:-f?(\d+))?$/;

export const contextListInputSchema = z.strictObject({
  kind: z.enum(["folds", "outputs"]).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const contextExpandInputSchema = z.strictObject({
  handle: z.string().min(2).max(40),
  offset: z.number().int().min(0).optional(),
  grep: z.string().min(1).max(200).optional(),
});

function scope(ctx: ToolContext) {
  if (!ctx.log || !ctx.runId) throw new Error("context tools are not available in this run");
  return { db: ctx.log, runId: ctx.runId, h: chainHistory(ctx.log, ctx.runId) };
}

const tok = (chars: number): string => {
  const t = approxTokens(chars);
  return t >= 1000 ? `~${(t / 1000).toFixed(1)}k tok` : `~${t} tok`;
};

export const contextListTool: ToolDef = {
  name: "context_list",
  description:
    "List folded spans (f handles) and tool outputs no longer shown in full (o handles: masked, spilled or folded), with seq range, label and size. Newest last.",
  inputSchema: contextListInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  concurrency: "serial",
  validate: deriveValidate(contextListInputSchema, () => null),
  run: (args, ctx) => {
    const { kind, limit } = args as z.infer<typeof contextListInputSchema>;
    const { db, runId, h } = scope(ctx);
    const n = limit ?? 30;
    const out: { folds?: string[]; outputs?: string[]; hint: string } = { hint: 'context_expand("<handle>") shows one verbatim.' };
    if (kind !== "outputs") {
      out.folds = foldRecords(h)
        .slice(-n)
        .map((f) => `${f.handle} seq ${f.seqFrom}-${f.seqTo} ${tok(f.chars)}: ${f.label}`);
    }
    if (kind !== "folds") {
      out.outputs = outputRecords(db, runId, h)
        .filter((o) => o.status !== "live")
        .slice(-n)
        .map((o) => `${o.handle} ${o.status} ${tok(o.chars)}: ${o.label}`);
    }
    return out;
  },
};

export const contextExpandTool: ToolDef = {
  name: "context_expand",
  description:
    "Show the verbatim content behind a handle from context_list or a fold card (o17, f3, f1-4), 6000 chars at a time. Pass offset to page, or grep for windows around a phrase.",
  inputSchema: contextExpandInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  concurrency: "serial",
  validate: deriveValidate(contextExpandInputSchema, () => null),
  run: (args, ctx) => {
    const { handle, offset, grep } = args as z.infer<typeof contextExpandInputSchema>;
    const m = HANDLE.exec(handle.trim());
    if (m === null) return { found: false, handle, error: "unknown handle: use one from context_list, like o17 or f3" };
    const { db, runId, h } = scope(ctx);
    const opts = { ...(offset !== undefined ? { offset } : {}), ...(grep !== undefined ? { grep } : {}) };
    const outputs = outputRecords(db, runId, h);
    let text: string;
    let header: string;
    if (m[1] === "o") {
      if (m[3] !== undefined) return { found: false, handle, error: "an o handle names one output" };
      const o = outputs.find((x) => x.seq === Number(m[2]));
      if (!o) return { found: false, handle };
      header = `${o.handle} ${o.label}`;
      text = renderOutput(o.event);
    } else {
      const folds = foldRecords(h);
      const from = Number(m[2]);
      const to = m[3] !== undefined ? Number(m[3]) : from;
      const picked = folds.slice(from - 1, to);
      if (from < 1 || to < from || picked.length === 0) return { found: false, handle };
      const bySeq = new Map(outputs.map((o) => [o.seq, o]));
      header = `${handle} seq ${picked[0]!.seqFrom}-${picked[picked.length - 1]!.seqTo}`;
      text = picked.map((f) => renderFoldVerbatim(f, bySeq)).join("\n\n");
    }
    const page = pageText(text, EXPAND_CAP, opts);
    return {
      found: true,
      handle,
      header,
      total: page.total,
      ...(page.matches !== undefined ? { matches: page.matches } : { from: page.offset, to: page.offset + page.content.length }),
      truncated: page.truncated,
      content: page.content,
    };
  },
};

export const CONTEXT_TOOLS: readonly ToolDef[] = [contextListTool, contextExpandTool];
