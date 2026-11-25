import { z } from "zod";
import { AskId, Attachment, SessionId, TurnId } from "./common.ts";

export const PromptParams = z.strictObject({
  sessionId: SessionId,
  text: z.string().max(1000000),
  attachments: z.array(Attachment).max(32).optional(),
});
export const PromptResult = z.strictObject({
  disposition: z.enum(["started", "handled"]),
  turnId: TurnId.optional(),
});

export const TurnInterruptParams = z.strictObject({ sessionId: SessionId });
export const TurnInterruptResult = z.strictObject({ sessionId: SessionId });

export const TurnSteerParams = z.strictObject({
  sessionId: SessionId,
  text: z.string().min(1).max(1000000),
});
export const TurnSteerResult = z.strictObject({ sessionId: SessionId });

export const TurnBtwParams = z.strictObject({
  sessionId: SessionId,
  text: z.string().min(1).max(1000000),
});
export const TurnBtwResult = z.strictObject({ sessionId: SessionId });

export const TurnUndoParams = z.strictObject({ sessionId: SessionId });
export const TurnUndoResult = z.strictObject({ sessionId: SessionId });

export const TurnRedoParams = z.strictObject({ sessionId: SessionId });
export const TurnRedoResult = z.strictObject({ sessionId: SessionId });

export const TurnEditLastParams = z.strictObject({
  sessionId: SessionId,
  text: z.string().min(1).max(1000000),
});
export const TurnEditLastResult = z.strictObject({ sessionId: SessionId });

export const ApprovalsRespondParams = z.strictObject({
  sessionId: SessionId,
  askId: AskId,
  argHash: z.string().min(1).max(512),
  decision: z.enum(["once", "run", "project", "deny"]),
  reason: z.string().max(4096).optional(),
});
export const ApprovalsRespondResult = z.strictObject({
  accepted: z.boolean(),
  outcome: z.enum(["already_answered", "stale"]).optional(),
});

export const AskUserRespondParams = z.strictObject({
  sessionId: SessionId,
  askId: AskId,
  answer: z.string().max(1000000),
});
export const AskUserRespondResult = z.strictObject({
  accepted: z.boolean(),
  outcome: z.enum(["already_answered", "stale"]).optional(),
});
