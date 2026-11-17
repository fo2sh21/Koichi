import { z } from "zod";
import { wallClock } from "../core/clock.ts";
import { deriveValidate, type ToolDef } from "./contracts.ts";

export const currentTimeInputSchema = z.strictObject({});

export const currentTimeTool: ToolDef = {
  name: "current_time",
  description: "Returns the current date and time (UTC, ISO 8601). Use it instead of guessing the date.",
  inputSchema: currentTimeInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  validate: deriveValidate(currentTimeInputSchema, () => null),
  run: () => ({ now: new Date(wallClock()).toISOString() }),
};
