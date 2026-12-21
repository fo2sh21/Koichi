import { z } from "zod";
import { chainHistory, historyCardGroups } from "../context/fold/chain.ts";
import { pageText } from "../context/fold/history.ts";
import { cleanText } from "../context/recall/fts.ts";
import { approxTokens, foldRecords, oneLine, outputRecords, renderFoldVerbatim, renderOutput } from "../context/recall/handles.ts";
import { foldRequests, parseHandle, renderSpanVerbatim, spanRange, spanResultTaint } from "../context/recall/stash-requests.ts";
import { firstTaintedEvent, refusalForTaint } from "../context/recall/taint.ts";
import { contextFileTool } from "./context-file.ts";
import { deriveValidate, type ToolContext, type ToolDef } from "./contracts.ts";

const EXPAND_CAP = 6_000;

export const contextListInputSchema = z.strictObject({
  kind: z.enum(["folds", "outputs"]).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

export const contextFoldInputSchema = z.strictObject({
  handle: z.string().min(2).max(40).optional(),
  seqFrom: z.number().int().min(0).optional(),
  seqTo: z.number().int().min(0).optional(),
  label: z.string().min(1).max(200),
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

function foldsBySummarizing(h: ReturnType<typeof chainHistory>): boolean {
  for (let i = h.events.length - 1; i >= 0; i--) {
    const e = h.events[i]!;
    if (e.kind !== "model.request") continue;
    try {
      const p = JSON.parse(e.payload) as { passBack?: unknown };
      return p.passBack === "omit-as-run";
    } catch {
      return false;
    }
  }
  return false;
}

const tok = (chars: number): string => {
  const t = approxTokens(chars);
  return t >= 1000 ? `~${(t / 1000).toFixed(1)}k tok` : `~${t} tok`;
};

export const contextListTool: ToolDef = {
  name: "context_list",
  description:
    "List folded spans (f handles; merged groups like f1-9 with members) and tool outputs no longer shown in full (o handles: masked, spilled or folded), with seq range, label and size.",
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
    const out: { folds?: string[]; merged?: string[]; outputs?: string[]; stashed?: string[]; hint: string } = { hint: 'context_expand("<handle>") shows one verbatim.' };
    if (kind !== "outputs") {
      out.folds = foldRecords(h)
        .slice(-n)
        .map((f) => `${f.handle} seq ${f.seqFrom}-${f.seqTo} ${tok(f.chars)}: ${f.label}`);
      const merged = historyCardGroups(h).filter((g) => g.from !== g.to).slice(-n);
      if (merged.length > 0) {
        out.merged = merged.map((g) => {
          const members = Array.from({ length: g.to - g.from + 1 }, (_, k) => `f${g.from + k}`).join(" ");
          return `f${g.from}-${g.to} seq ${g.card.seqFrom}-${g.card.seqTo}: ${members}`;
        });
      }
    }
    if (kind !== "folds") {
      out.outputs = outputRecords(db, runId, h)
        .filter((o) => o.status !== "live")
        .slice(-n)
        .map((o) => `${o.handle} ${o.status} ${tok(o.chars)}: ${o.label}`);
    }
    const stashed = foldRequests(db, runId)
      .filter((r) => !foldsBySummarizing(h) || r.applied)
      .slice(-n);
    if (stashed.length > 0) {
      out.stashed = stashed.map((r) => `${r.span ? `s${r.span.from}-${r.span.to}` : r.handle} ${r.applied ? "applied" : "pending"}: ${r.label}`);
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
    const target = parseHandle(handle);
    if (target === null) return { found: false, handle, error: "unknown handle: use one from context_list, like o17, f3 or s40-77" };
    const { db, runId, h } = scope(ctx);
    const opts = { ...(offset !== undefined ? { offset } : {}), ...(grep !== undefined ? { grep } : {}) };
    const outputs = outputRecords(db, runId, h);
    let text: string;
    let header: string;
    if (target.kind === "o") {
      const o = outputs.find((x) => x.seq === target.seq);
      if (!o) return { found: false, handle };
      if (ctx.inScript) {
        const taint = firstTaintedEvent(h.events, [o.event], ctx.taintLookup);
        if (taint !== null) throw refusalForTaint(taint);
      }
      header = `${o.handle} ${o.label}`;
      text = renderOutput(o.event);
    } else if (target.kind === "f") {
      const picked = foldRecords(h).slice(target.from - 1, target.to);
      if (target.from < 1 || picked.length === 0) return { found: false, handle };
      if (ctx.inScript) {
        const taint = firstTaintedEvent(h.events, picked.flatMap((f) => f.events), ctx.taintLookup);
        if (taint !== null) throw refusalForTaint(taint);
      }
      const bySeq = new Map(outputs.map((o) => [o.seq, o]));
      header = `${handle} seq ${picked[0]!.seqFrom}-${picked[picked.length - 1]!.seqTo}`;
      text = picked.map((f) => renderFoldVerbatim(f, bySeq)).join("\n\n");
    } else {
      if (ctx.inScript) {
        const span = spanResultTaint(db, h, target.from, target.to);
        const taint = firstTaintedEvent(h.events, span.events, ctx.taintLookup) ?? (span.hasExternalItem ? "external" : null);
        if (taint !== null) throw refusalForTaint(taint);
      }
      header = `${handle} seq ${target.from}-${target.to}`;
      text = renderSpanVerbatim(db, h, target.from, target.to);
      if (text.length === 0) return { found: false, handle };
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

export const contextFoldTool: ToolDef = {
  name: "context_fold",
  description:
    "Stash a span you no longer need (a handle like o17 or f3, or seqFrom..seqTo) behind a one-line stub. Applied at the next compaction; context_expand brings it back verbatim.",
  inputSchema: contextFoldInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  concurrency: "serial",
  validate: deriveValidate(contextFoldInputSchema, (raw) => {
    const a = raw as { handle?: unknown; seqFrom?: unknown; seqTo?: unknown };
    const range = a.seqFrom !== undefined || a.seqTo !== undefined;
    if ((a.handle !== undefined) === range) return "give either handle or seqFrom and seqTo";
    return null;
  }),
  run: (args, ctx) => {
    const { handle, seqFrom, seqTo, label } = args as z.infer<typeof contextFoldInputSchema>;
    if ((handle !== undefined) === (seqFrom !== undefined || seqTo !== undefined)) return { queued: false, error: "give either handle or seqFrom and seqTo" };
    const { db, runId, h } = scope(ctx);
    if (foldsBySummarizing(h)) return { queued: false, error: "this provider folds by summarizing; context_fold is not available" };
    const last = h.events.length > 0 ? h.events[h.events.length - 1]!.seq : -1;
    let name: string;
    let span: { from: number; to: number } | null = null;
    if (handle !== undefined) {
      const target = parseHandle(handle);
      if (target === null) return { queued: false, error: "unknown handle: use one from context_list" };
      if (target.kind === "o" && !outputRecords(db, runId, h).some((o) => o.seq === target.seq)) return { queued: false, error: `no output ${handle}` };
      const range = spanRange(h, target);
      if (range === null) return { queued: false, error: `no fold ${handle}` };
      if (target.kind !== "o" && range.from > last) return { queued: false, error: `nothing at or after #${range.from} yet` };
      if (target.kind !== "o") span = { from: range.from, to: Math.min(range.to, last) };
      name = handle.trim();
    } else {
      if (seqFrom === undefined || seqTo === undefined || seqTo < seqFrom) return { queued: false, error: "seqFrom and seqTo must both be given, seqFrom <= seqTo" };
      if (seqFrom > last) return { queued: false, error: `nothing at or after #${seqFrom} yet` };
      span = { from: seqFrom, to: Math.min(seqTo, last) };
      name = `s${span.from}-${span.to}`;
    }
    return { queued: true, handle: name, ...(span ? { span: `s${span.from}-${span.to}` } : {}), label: oneLine(cleanText(label)), appliesAt: "next compaction point" };
  },
};

export const CONTEXT_TOOLS: readonly ToolDef[] = [contextListTool, contextExpandTool, contextFoldTool, contextFileTool];
