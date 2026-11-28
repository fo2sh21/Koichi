import { z } from "zod";

export const SessionId = z.string().min(1).max(256);
export type SessionId = z.infer<typeof SessionId>;

export const TurnId = z.string().min(1).max(256);
export type TurnId = z.infer<typeof TurnId>;

export const ItemId = z.string().min(1).max(256);
export type ItemId = z.infer<typeof ItemId>;

export const AskId = z.string().min(1).max(256);
export type AskId = z.infer<typeof AskId>;

export const ClientId = z.string().min(1).max(256);
export type ClientId = z.infer<typeof ClientId>;

export const Cursor = z.number().int().min(0);
export type Cursor = z.infer<typeof Cursor>;

export const Mode = z.enum(["plan", "build", "smart", "auto"]);
export type Mode = z.infer<typeof Mode>;

export const Effort = z.enum(["low", "medium", "high", "xhigh"]);
export type Effort = z.infer<typeof Effort>;

export const Scope = z.enum(["read", "operate", "approve", "admin"]);
export type Scope = z.infer<typeof Scope>;

export const ClientKind = z.enum(["human", "agent"]);
export type ClientKind = z.infer<typeof ClientKind>;

export const Attachment = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("file"),
    path: z.string().min(1).max(4096),
    range: z.strictObject({ start: z.number().int().min(0), end: z.number().int().min(0) }).optional(),
  }),
  z.strictObject({
    kind: z.literal("image"),
    mime: z.string().min(1).max(128),
    dataBase64: z.string().min(1).max(4 * 1024 * 1024),
  }),
]);
export type Attachment = z.infer<typeof Attachment>;

export const Session = z.strictObject({
  sessionId: SessionId,
  title: z.string().min(1).max(256).optional(),
  projectRoot: z.string().min(1),
  mode: Mode,
  model: z.string().min(1).optional(),
  effort: Effort.optional(),
  archived: z.boolean().optional(),
  turnCount: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  unread: z.boolean().optional(),
});
export type Session = z.infer<typeof Session>;
