import { z } from "zod";
import { allowedToolsIncludes } from "../gateway/plan-envelope-check.ts";
import { deriveValidate, type ToolDef } from "./contracts.ts";

export const requestToolInputSchema = z.strictObject({
  capability: z.string().min(1).max(200),
  reason: z.string().min(1).max(500),
  fallback: z.string().max(500).optional(),
});

export const requestToolTool: ToolDef = {
  name: "request_tool",
  version: "1.0.0",
  description: "Ask for a capability; reports when a matching tool exists but is not allowed in this run.",
  inputSchema: requestToolInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  validate: deriveValidate(requestToolInputSchema, () => null),
  run: (args, ctx) => {
    const capability = (args as { capability: string }).capability;
    const match = findKnownTool(capability, ctx.knownTools ?? []);
    if (match !== undefined && !allowedToolsIncludes(ctx.allowedTools ?? [], match, ctx.mcp?.lookup(match) !== undefined)) {
      return {
        available: false,
        exists: true,
        tool: match,
        capability,
        message: `${match} exists but is not allowed in this run. Ask the user to allow it, or continue with the fallback.`,
      };
    }
    return {
      available: false,
      capability,
      message: "No tool provides this capability in this run. Continue with the fallback, or ask the user.",
    };
  },
};

function findKnownTool(capability: string, knownTools: readonly string[]): string | undefined {
  if (knownTools.includes(capability)) return capability;
  const words = new Set(capability.toLowerCase().split(/[^a-z0-9_]+/));
  return [...knownTools].sort().find((name) => words.has(name.toLowerCase()));
}
