import { z } from "zod";
import { deriveValidate, type ToolDef } from "./contracts.ts";
import { TOOLSETS, knownToolsets } from "./toolsets.ts";

export const requestToolsetInputSchema = z.strictObject({
  name: z.string().min(1).max(200),
  reason: z.string().min(1).max(500),
});

export function unknownToolsetReason(name: unknown): string | null {
  if (typeof name !== "string" || !Object.hasOwn(TOOLSETS, name)) {
    const shown = typeof name === "string" ? JSON.stringify(name) : String(name);
    return `unknown toolset ${shown} (known toolsets: ${knownToolsets().join(", ")})`;
  }
  return null;
}

export const requestToolsetTool: ToolDef = {
  name: "request_toolset",
  version: "1.0.0",
  description: "Request a named toolset for the rest of the run after approval; applies at the next model turn.",
  inputSchema: requestToolsetInputSchema,
  schemaVersion: 1,
  tier: "config",
  effectClass: "self_config",
  validate: deriveValidate(requestToolsetInputSchema, (args) =>
    unknownToolsetReason((args as { name?: unknown }).name),
  ),
  run: (args) => {
    const { name } = args as { name: string };
    return { accepted: true, toolset: name, appliesAt: "next model turn, after compaction" };
  },
};
