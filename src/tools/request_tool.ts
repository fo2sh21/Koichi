import { z } from "zod";
import { deriveValidate, type ToolDef } from "./contracts.ts";

export const requestToolInputSchema = z.strictObject({
  capability: z.string().min(1).max(200),
  reason: z.string().min(1).max(500),
  fallback: z.string().max(500).optional(),
});

export const requestToolTool: ToolDef = {
  name: "request_tool",
  version: "1.0.0",
  description: "Ask for a capability no tool provides; records the gap in the event log.",
  inputSchema: requestToolInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  validate: deriveValidate(requestToolInputSchema, () => null),
  run: (args) => {
    const capability = (args as { capability: string }).capability;
    return {
      available: false,
      capability,
      message: "No tool provides this capability in this run. Continue with the fallback, or ask the user.",
    };
  },
};
