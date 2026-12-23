import { z } from "zod";
import { dependentsView } from "../index/dependents.ts";
import { indexServiceFor } from "../index/services.ts";
import { findSymbolView, outlineView, readSymbolView, repoMapView } from "../index/views.ts";
import { deriveValidate, type ToolContext, type ToolDef } from "./contracts.ts";

function service(ctx: ToolContext) {
  if (!ctx.stateDir) throw new Error("code graph unavailable: no state dir");
  return indexServiceFor(ctx.projectRoot, ctx.stateDir);
}

const handle = z.string().min(1).max(500);

export const findSymbolInputSchema = z.strictObject({ query: z.string().min(1).max(200), kind: z.string().min(1).max(32).optional() });
export const outlineInputSchema = z.strictObject({ target: handle, depth: z.number().int().min(0).max(3).optional() });
export const readSymbolInputSchema = z.strictObject({ handle });
export const repoMapInputSchema = z.strictObject({ focus: z.array(handle).max(20).optional(), budget: z.number().int().min(200).max(8000).optional() });

const readOnly = { schemaVersion: 1, tier: "read", effectClass: "read", reversibility: "reversible", version: "1.0.0" } as const;

export const findSymbolTool: ToolDef = {
  ...readOnly,
  name: "find_symbol",
  description: "Find definitions by name or words in the name. One line each: handle, kind, lines, signature.",
  inputSchema: findSymbolInputSchema,
  validate: deriveValidate(findSymbolInputSchema, () => null),
  run: (args, ctx) => {
    const a = args as z.infer<typeof findSymbolInputSchema>;
    return findSymbolView(service(ctx), a.query, a.kind);
  },
};

export const outlineTool: ToolDef = {
  ...readOnly,
  name: "outline",
  description: "Show a file, symbol (path#Name) or directory with function bodies elided. depth 0 also folds classes.",
  inputSchema: outlineInputSchema,
  validate: deriveValidate(outlineInputSchema, () => null),
  run: (args, ctx) => {
    const a = args as z.infer<typeof outlineInputSchema>;
    return outlineView(service(ctx), a.target, a.depth ?? 1);
  },
};

export const readSymbolTool: ToolDef = {
  ...readOnly,
  name: "read_symbol",
  description: "Read one symbol's exact current source by handle (path#Name). The text can be used as old_string for edit_file.",
  inputSchema: readSymbolInputSchema,
  validate: deriveValidate(readSymbolInputSchema, () => null),
  run: (args, ctx) => readSymbolView(service(ctx), (args as z.infer<typeof readSymbolInputSchema>).handle),
};

export const repoMapTool: ToolDef = {
  ...readOnly,
  name: "repo_map",
  description: "Ranked map of the repo's most connected files and their top symbols, optionally focused on files or handles.",
  inputSchema: repoMapInputSchema,
  validate: deriveValidate(repoMapInputSchema, () => null),
  run: (args, ctx) => {
    const a = args as z.infer<typeof repoMapInputSchema>;
    return repoMapView(service(ctx), a.focus ?? [], a.budget ?? 1500);
  },
};

export const dependentsInputSchema = z.strictObject({ target: handle });

export const dependentsTool: ToolDef = {
  ...readOnly,
  name: "dependents",
  description: "What depends on a file or symbol (path or path#Name): direct users, the files that use those, and tests. Check it before a change that others rely on.",
  inputSchema: dependentsInputSchema,
  validate: deriveValidate(dependentsInputSchema, () => null),
  run: (args, ctx) => dependentsView(service(ctx), (args as z.infer<typeof dependentsInputSchema>).target),
};

export const CODE_GRAPH_TOOLS: readonly ToolDef[] = [repoMapTool, findSymbolTool, outlineTool, readSymbolTool];
