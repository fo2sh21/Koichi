import { z } from "zod";
import { deriveValidate, type ToolDef } from "./contracts.ts";

export const askUserInputSchema = z.strictObject({
  question: z.string().min(1),
  options: z.array(z.string().min(1)).optional(),
  why: z.string().optional(),
});

export const askUserTool: ToolDef = {
  name: "ask_user",
  description: "Ask the user a question when you need their decision or more detail. Give the options you see and why you are asking.",
  inputSchema: askUserInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  validate: deriveValidate(askUserInputSchema, () => null),
  // Never auto-answered: until the kernel pauses on this call, it fails rather than invent a reply.
  run: () => {
    throw new Error("ask_user cannot pause the run yet; state the question in your final answer instead");
  },
};
