import { z } from "zod";
import { MCP_CALL_TOOL, MCP_SEARCH_TOOL } from "../mcp/types.ts";
import { deriveValidate, type ToolDef } from "./contracts.ts";

export const mcpSearchInputSchema = z.strictObject({
  query: z.string().optional(),
  server: z.string().optional(),
});

export const mcpCallInputSchema = z.strictObject({
  tool: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

export const mcpSearchTool: ToolDef = {
  name: MCP_SEARCH_TOOL,
  version: "1.0.0",
  description: "Find tools and resources on connected servers.",
  inputSchema: mcpSearchInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  reversibility: "reversible",
  concurrency: "parallel",
  taintsOutput: true,
  validate: deriveValidate(mcpSearchInputSchema, () => null),
  run: async (args, ctx) => {
    if (!ctx.mcp) return "MCP servers are not available in this run.";
    const input = (args ?? {}) as z.infer<typeof mcpSearchInputSchema>;
    const callCtx = ctx.mcpCall ?? {
      sessionId: ctx.sessionId ?? ctx.runId ?? "mcp",
      projectRoot: ctx.projectRoot,
      mayStart: false,
      acceptClean: false,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    };
    return ctx.mcp.search(
      {
        ...(input.query !== undefined ? { query: input.query } : {}),
        ...(input.server !== undefined ? { server: input.server } : {}),
      },
      callCtx,
    );
  },
};

export const mcpCallTool: ToolDef = {
  name: MCP_CALL_TOOL,
  version: "1.0.0",
  description: "Call a tool found with mcp_search.",
  inputSchema: mcpCallInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  reversibility: "reversible",
  concurrency: "parallel",
  taintsOutput: true,
  validate: deriveValidate(mcpCallInputSchema, () => null),
  run: (args, ctx) => {
    if (!ctx.mcp) return "MCP servers are not available in this run.";
    const prepared = ctx.mcp.rewrite(args);
    if (!prepared.ok) return prepared.message;
    return "This call was not prepared for execution; search with mcp_search first.";
  },
};

export const MCP_BRIDGE_TOOLS: readonly ToolDef[] = Object.freeze([mcpSearchTool, mcpCallTool]);
