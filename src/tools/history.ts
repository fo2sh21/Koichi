import { z } from "zod";
import { chainHistory } from "../context/fold/chain.ts";
import { historyExpand, historyFind, pageInfo } from "../context/fold/history.ts";
import { renderEntry } from "../context/fold/render.ts";
import { searchOutputs } from "../context/recall/fts.ts";
import { withFullOutput } from "../context/recall/full-output.ts";
import { firstTaintedSeq, refusalForTaint } from "../context/recall/taint.ts";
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
    "Search this session's earlier tool actions, including folded ones. One #seq line per match, newest last. text also searches full tool output text; those hits come under outputs with a snippet.",
  inputSchema: historyFindInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  concurrency: "serial",
  validate: deriveValidate(historyFindInputSchema, () => null),
  run: (args, ctx) => {
    const { limit, ...filter } = args as z.infer<typeof historyFindInputSchema>;
    const h = history(ctx);
    const found = historyFind(h.entries, filter, limit ?? 20);
    if (filter.text === undefined) {
      if (ctx.inScript) {
        const taint = firstTaintedSeq(h.events, found.map((e) => e.seq), ctx.taintLookup);
        if (taint !== null) throw refusalForTaint(taint);
      }
      return { matches: found.map(renderEntry) };
    }
    const kindSeqs = filter.kind === undefined ? null : new Set(h.entries.filter((e) => e.kind === filter.kind).map((e) => e.seq));
    const inRange = h.events.filter(
      (e) =>
        (filter.seqFrom === undefined || e.seq >= filter.seqFrom) &&
        (filter.seqTo === undefined || e.seq <= filter.seqTo) &&
        (kindSeqs === null || kindSeqs.has(e.seq)),
    );
    const hits = searchOutputs(ctx.log!, inRange, filter.text, limit ?? 20);
    if (ctx.inScript) {
      const taint = firstTaintedSeq(h.events, [...found.map((e) => e.seq), ...hits.map((o) => o.seq)], ctx.taintLookup);
      if (taint !== null) throw refusalForTaint(taint);
    }
    const outputs = hits.map((o) => `#${o.seq} ${o.tool}: ${o.snippet}`);
    return { matches: found.map(renderEntry), outputs };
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
    const events = history(ctx).events;
    if (ctx.inScript) {
      const taint = firstTaintedSeq(events, [seq], ctx.taintLookup);
      if (taint !== null) throw refusalForTaint(taint);
    }
    const event = events.find((e) => e.seq === seq);
    const x = historyExpand(event ? [withFullOutput(ctx.log!, event)] : [], seq, EXPAND_CAP, {
      ...(offset !== undefined ? { offset } : {}),
      ...(grep !== undefined ? { grep } : {}),
    });
    if (x === null) return { found: false, seq };
    return {
      found: true,
      seq: x.seq,
      kind: x.kind,
      ...pageInfo(x),
      content: x.content,
    };
  },
};

export const HISTORY_TOOLS: readonly ToolDef[] = [historyFindTool, historyExpandTool];
