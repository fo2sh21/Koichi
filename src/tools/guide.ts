import { z } from "zod";
import { deriveValidate, type ToolDef } from "./contracts.ts";

export const guideInputSchema = z.strictObject({
  name: z.string().min(1).max(64).optional(),
});

export const guideTool: ToolDef = {
  name: "guide",
  version: "1.0.0",
  description: "List or open guides printed by configured user programs. Omit name to list available guides, or pass name to run the approved guide program.",
  inputSchema: guideInputSchema,
  schemaVersion: 1,
  tier: "spawn",
  effectClass: "process_spawn",
  reversibility: "reversible",
  concurrency: "serial",
  taintsOutput: true,
  validate: deriveValidate(guideInputSchema, () => null),
  run: async (args, ctx) => {
    const guides = ctx.guides;
    if (!guides) throw new Error("guides are not available in this run");
    const a = args as z.infer<typeof guideInputSchema>;
    if (a.name === undefined) {
      return guides.listText();
    }
    const opened = await guides.open(a.name, {
      sessionId: ctx.sessionId ?? ctx.runId ?? "guide",
      projectRoot: ctx.projectRoot,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(ctx.guideCheck ? { check: ctx.guideCheck } : {}),
    });
    if (!opened.ok) throw new Error(opened.message);
    return opened.text;
  },
};
