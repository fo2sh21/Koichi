import { z } from "zod";
import { checkUserQuote } from "../context/ledger/quote.ts";
import { addLedgerEntry } from "../context/ledger/store.ts";
import { deriveValidate, type ToolDef } from "./contracts.ts";

const LISTED = 10;
const PREVIEW = 80;

export const noteDecisionInputSchema = z.strictObject({
  quote: z.string().min(3).max(400),
  topic: z.string().min(1).max(80),
  userMessageSeq: z.number().int().optional(),
});

export const noteDecisionTool: ToolDef = {
  name: "note_decision",
  description:
    "Pin a user decision or correction so it outlasts compaction. quote: word for word from one user message. Omit userMessageSeq; the tool finds the message.",
  inputSchema: noteDecisionInputSchema,
  schemaVersion: 1,
  tier: "read",
  effectClass: "read",
  concurrency: "serial",
  validate: deriveValidate(noteDecisionInputSchema, () => null),
  run: (args, ctx) => {
    if (!ctx.log || !ctx.runId) throw new Error("note_decision is not available in this run");
    const { quote, topic, userMessageSeq } = args as z.infer<typeof noteDecisionInputSchema>;
    const check = checkUserQuote(ctx.log, ctx.runId, quote, userMessageSeq);
    if (!check.ok) {
      return {
        recorded: false,
        reason: check.reason,
        userMessages: check.userMessages.slice(-LISTED).map((m) => `#${m.seq}: ${m.text.slice(0, PREVIEW)}`),
      };
    }
    const { entry, added } = addLedgerEntry(ctx.log, ctx.runId, { runId: ctx.runId }, { kind: "decision", text: check.text, source: "note_decision", seq: check.seq, topic });
    return { recorded: true, id: entry.id, seq: entry.seq, alreadyPinned: !added };
  },
};
