import { z } from "zod";
import { chainHistory } from "../context/fold/chain.ts";
import { pageText } from "../context/fold/history.ts";
import { fileAtCheckpoint } from "../context/recall/file-at.ts";
import { cleanText } from "../context/recall/fts.ts";
import { deriveValidate, type ToolDef } from "./contracts.ts";

const CAP = 6_000;

export const contextFileInputSchema = z.strictObject({
  path: z.string().min(1).max(500),
  at: z.number().int().min(0),
  offset: z.number().int().min(0).optional(),
  grep: z.string().min(1).max(200).optional(),
});

export const contextFileTool: ToolDef = {
  name: "context_file",
  description:
    "Show a file as it was at the last checkpoint at or before #seq at, replaying later tool writes when recorded, and whether it changed since. 6000 chars at a time; offset pages, grep gives windows.",
  inputSchema: contextFileInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  concurrency: "serial",
  validate: deriveValidate(contextFileInputSchema, () => null),
  run: (args, ctx) => {
    const { path, at, offset, grep } = args as z.infer<typeof contextFileInputSchema>;
    if (!ctx.log || !ctx.runId) throw new Error("context tools are not available in this run");
    const r = fileAtCheckpoint(chainHistory(ctx.log, ctx.runId), { stateDir: ctx.stateDir, projectRoot: ctx.projectRoot, path, at });
    if (!r.ok) return { found: false, error: r.error };
    const page = pageText(r.content, CAP, { ...(offset !== undefined ? { offset } : {}), ...(grep !== undefined ? { grep } : {}) });
    return {
      found: true,
      path: r.path,
      ...(r.checkpoint !== undefined ? { checkpoint: `#${r.checkpoint.seq} ${r.checkpoint.label}` } : {}),
      source: r.source,
      exact: r.exact,
      ...(r.note !== undefined ? { note: r.note } : {}),
      existed: r.existed,
      changedSince: r.changedSince,
      comparedWith: "the current file on disk",
      total: page.total,
      ...(page.matches !== undefined ? { matches: page.matches } : { from: page.offset, to: page.offset + page.content.length }),
      truncated: page.truncated,
      content: cleanText(page.content),
    };
  },
};
