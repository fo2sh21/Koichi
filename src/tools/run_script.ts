import { z } from "zod";
import { CODE_MODE_CAPS } from "../codemode/profile.ts";
import { foldOutput, runScript } from "../codemode/sandbox.ts";
import { deriveValidate, type ToolDef } from "./contracts.ts";

const schema = z.object({ code: z.string().min(1).max(CODE_MODE_CAPS.codeChars) }).strict();

export const runScriptTool: ToolDef = {
  name: "run_script",
  description: "Run JavaScript that calls read-only tools as await tools.<name>(args) and prints with text(); only for several independent calls you can plan up front. See Code mode.",
  inputSchema: schema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  concurrency: "serial",
  taintsOutput: false,
  fold: (result, maxChars) => foldOutput(typeof result === "string" ? result : JSON.stringify(result), Math.max(0, maxChars - 120)),
  validate: deriveValidate(schema, () => null),
  run: async (args, ctx) => {
    if (!ctx.script) throw new Error("run_script is only available inside a run");
    return runScript((args as { code: string }).code, ctx.script, ctx.signal);
  },
};
