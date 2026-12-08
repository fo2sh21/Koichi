import { z } from "zod";
import { chainHistory } from "../context/fold/chain.ts";
import { historyExpand, historyFind } from "../context/fold/history.ts";
import { renderEntry } from "../context/fold/render.ts";
import { deriveValidate, type ToolContext, type ToolDef } from "./contracts.ts";

const EXPAND_CAP = 6_000;

export const historyFindInputSchema = z.strictObject({
  kind: z.enum(["read", "edit", "cmd", "error", "verifier", "approval", "todo", "checkpoint"]).optional(),
  path: z.string().min(1).max(500).optional(),
  text: z.string().min(1).max(200).optional(),
  seqFrom: z.number().int().optional(),
  seqTo: z.number().int().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const historyExpandInputSchema = z.strictObject({
  seq: z.number().int(),
  offset: z.number().int().min(0).optional(),
  grep: z.string().min(1).max(200).optional(),
});

function history(ctx: ToolContext) {
  if (!ctx.log || !ctx.runId) throw new Error("history is not available in this run");
  return chainHistory(ctx.log, ctx.runId);
}

export const historyFindTool: ToolDef = {
  name: "history_find",
  description:
    "Search this session's earlier tool actions (reads, edits, commands, errors, todos), including ones folded out of context. Returns one #seq line per match, newest last.",
  inputSchema: historyFindInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  concurrency: "serial",
  validate: deriveValidate(historyFindInputSchema, () => null),
  run: (args, ctx) => {
    const { limit, ...filter } = args as z.infer<typeof historyFindInputSchema>;
    const found = historyFind(history(ctx).entries, filter, limit ?? 20);
    return { matches: found.map(renderEntry) };
  },
};

export const historyExpandTool: ToolDef = {
  name: "history_expand",
  description:
    "Show the full recorded event for a #seq from history_find or a fold card, 6000 chars at a time. Pass offset to page, or grep to get windows around a phrase.",
  inputSchema: historyExpandInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  concurrency: "serial",
  validate: deriveValidate(historyExpandInputSchema, () => null),
  run: (args, ctx) => {
    const { seq, offset, grep } = args as z.infer<typeof historyExpandInputSchema>;
    const x = historyExpand(history(ctx).events, seq, EXPAND_CAP, {
      ...(offset !== undefined ? { offset } : {}),
      ...(grep !== undefined ? { grep } : {}),
    });
    if (x === null) return { found: false, seq };
    return {
      found: true,
      seq: x.seq,
      kind: x.kind,
      total: x.total,
      ...(x.matches !== undefined ? { matches: x.matches } : { from: x.offset, to: x.offset + x.content.length }),
      truncated: x.truncated,
      content: x.content,
    };
  },
};

export const HISTORY_TOOLS: readonly ToolDef[] = [historyFindTool, historyExpandTool];
