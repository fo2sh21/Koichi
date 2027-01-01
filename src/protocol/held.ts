import { z } from "zod";
import { ClientId, ClientKind, ItemId, SessionId, TurnId } from "./common.ts";
import { AutoApprovedBy, Via } from "./turns.ts";

export const HeldId = z.string().regex(/^h[1-9][0-9]{0,15}$/, "heldId must be h<number>");

const heldFields = {
  heldId: HeldId,
  turnId: TurnId,
  itemId: ItemId,
  tool: z.string().min(1).max(256),
  title: z.string().min(1).max(4096),
  argHash: z.string().min(1).max(512),
  reason: z.string().max(4096),
  humanOnly: z.boolean(),
  irreversible: z.boolean().optional(),
  recheck: z.boolean().optional(),
};

export const ActionHeld = z.strictObject({ type: z.literal("action.held"), ...heldFields });

export const HeldAnswered = z.strictObject({
  type: z.literal("held.answered"),
  heldId: HeldId,
  decision: z.enum(["yes", "no"]),
  by: z.strictObject({
    clientId: ClientId,
    kind: ClientKind,
    program: z.string().min(1).max(256).optional(),
    actsAsUser: z.literal(true).optional(),
  }),
  reason: z.string().min(1).max(4096).optional(),
});

/** `detail` is every stored argument, since a title shows only the first line.
 * "approved" is a yes that has not run yet; "running" is one being carried out now. */
export const HeldAction = z.strictObject({ ...heldFields, detail: z.string().max(1_048_576), state: z.enum(["waiting", "approved", "running"]) });
export type HeldAction = z.infer<typeof HeldAction>;

export const HeldListParams = z.strictObject({ sessionId: SessionId });
export const HeldListResult = z.strictObject({ sessionId: SessionId, held: z.array(HeldAction) });

export const HeldAnswer = z.strictObject({
  heldId: HeldId,
  argHash: z.string().min(1).max(512),
  decision: z.enum(["yes", "no"]),
  reason: z.string().min(1).max(4096).optional(),
});
export type HeldAnswer = z.infer<typeof HeldAnswer>;

export const HeldRespondParams = z.strictObject({
  sessionId: SessionId,
  answers: z.array(HeldAnswer).min(1).max(256),
  via: Via.optional(),
  autoApprovedBy: AutoApprovedBy.optional(),
});
export type HeldRespondParams = z.infer<typeof HeldRespondParams>;

export const HeldOutcome = z.enum(["accepted", "already_answered", "stale", "needs_human"]);
export type HeldOutcome = z.infer<typeof HeldOutcome>;
export const HeldRespondResult = z.strictObject({
  results: z.array(z.strictObject({ heldId: HeldId, outcome: HeldOutcome })),
});
export type HeldRespondResult = z.infer<typeof HeldRespondResult>;
