import { z } from "zod";
import { SessionId } from "./common.ts";

const EntryId = z.string().min(1).max(64);

export const LedgerEntry = z.strictObject({
  id: z.string().min(1),
  kind: z.enum(["rule", "decision"]),
  text: z.string(),
  source: z.enum(["user_message", "slash", "instruction_file", "note_decision", "auto_extract", "tool_output"]),
  seq: z.number().int(),
  turn: z.number().int().optional(),
  path: z.string().optional(),
  topic: z.string().optional(),
  confirmed: z.boolean().optional(),
  program: z.string().min(1).max(256).optional(),
  proposed: z.boolean().optional(),
  stale: z.boolean().optional(),
  note: z.string().optional(),
});

export const LedgerListParams = z.strictObject({ sessionId: SessionId });
export const LedgerListResult = z.strictObject({ sessionId: SessionId, entries: z.array(LedgerEntry) });
export const LedgerRemoveParams = z.strictObject({ sessionId: SessionId, id: EntryId });
export const LedgerRemoveResult = z.strictObject({ sessionId: SessionId, id: z.string().min(1) });
export const LedgerConfirmParams = z.strictObject({ sessionId: SessionId, id: EntryId });
export const LedgerConfirmResult = z.strictObject({ sessionId: SessionId, id: z.string().min(1), confirmed: z.literal(true) });
