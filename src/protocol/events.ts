import { z } from "zod";
import { AskId, Attachment, ClientId, ClientKind, Cursor, Effort, ItemId, Mode, SessionId, TurnId } from "./common.ts";
import { ActionHeld, HeldAnswered } from "./held.ts";

export const TurnStarted = z.strictObject({
  type: z.literal("turn.started"),
  turnId: TurnId,
  mode: Mode,
  model: z.string().min(1).max(256),
});

export const TurnEnded = z.strictObject({
  type: z.literal("turn.ended"),
  turnId: TurnId,
  status: z.enum(["succeeded", "failed", "done_unverified", "interrupted", "paused"]),
  reason: z.string().max(4096).optional(),
  unverifiedEventIds: z.array(Cursor).optional(),
});

export const UserMessage = z.strictObject({
  type: z.literal("user_message"),
  turnId: TurnId,
  text: z.string(),
  attachments: z.array(Attachment).max(32).optional(),
  program: z.string().min(1).max(256).optional(),
  programText: z.string().optional(),
  programParts: z.array(z.strictObject({ program: z.string().min(1).max(256), text: z.string() })).optional(),
});

export const AssistantMessage = z.strictObject({
  type: z.literal("assistant_message"),
  turnId: TurnId,
  itemId: ItemId,
  text: z.string(),
});

export const Reasoning = z.strictObject({
  type: z.literal("reasoning"),
  turnId: TurnId,
  itemId: ItemId,
  text: z.string(),
});

export const ToolCall = z.strictObject({
  type: z.literal("tool_call"),
  turnId: TurnId,
  itemId: ItemId,
  tool: z.string().min(1).max(256),
  title: z.string().min(1).max(1024),
  args: z.unknown(),
});

export const ToolEdit = z.strictObject({
  path: z.string().min(1).max(4096),
  added: z.number().int().min(0),
  removed: z.number().int().min(0),
});

export const ToolResult = z.strictObject({
  type: z.literal("tool_result"),
  turnId: TurnId,
  itemId: ItemId,
  tool: z.string().min(1).max(256),
  status: z.enum(["ok", "error", "denied", "skipped"]),
  summary: z.string().min(1).max(4096),
  output: z.string().optional(),
  exitCode: z.number().int().optional(),
  edit: ToolEdit.optional(),
  truncated: z.boolean().optional(),
});

export const AskOpened = z.strictObject({
  type: z.literal("ask.opened"),
  askId: AskId,
  turnId: TurnId,
  kind: z.enum(["tool", "plan", "amendment", "ask_user", "verification"]),
  tool: z.string().min(1).max(256).optional(),
  title: z.string().min(1).max(4096),
  argHash: z.string().min(1).max(512).optional(),
  diffPreview: z.string().max(65536).optional(),
  choices: z.array(z.string().min(1).max(1024)).max(64).optional(),
  grantable: z.boolean().optional(),
  sessionAllowable: z.boolean().optional(),
  alwaysAllowable: z.boolean().optional(),
});

export const AskResolved = z.strictObject({
  type: z.literal("ask.resolved"),
  askId: AskId,
  decision: z.string().min(1).max(128),
  by: z.strictObject({
    clientId: ClientId,
    kind: ClientKind,
    program: z.string().min(1).max(256).optional(),
    actsAsUser: z.literal(true).optional(),
  }),
  reason: z.string().min(1).max(1024).optional(),
});

export const Verifier = z.strictObject({
  type: z.literal("verifier"),
  turnId: TurnId,
  itemId: ItemId,
  passed: z.boolean(),
  detail: z.string().max(8192),
});

export const Compaction = z.strictObject({
  type: z.literal("compaction"),
  turnId: TurnId,
  before: z.number().int().min(0),
  after: z.number().int().min(0),
});

export const SkillOpened = z.strictObject({
  type: z.literal("skill.opened"),
  name: z.string().min(1).max(256),
  who: z.enum(["model", "user", "compaction"]),
});

export const SessionUpdated = z.strictObject({
  type: z.literal("session.updated"),
  fields: z.record(z.string(), z.unknown()),
});

export const ModeChanged = z.strictObject({
  type: z.literal("mode.changed"),
  mode: Mode,
  by: z.string().min(1).max(256),
});

export const ModelChanged = z.strictObject({
  type: z.literal("model.changed"),
  model: z.string().min(1).max(256),
  effort: Effort.optional(),
  by: z.string().min(1).max(256),
});

export const SteerQueued = z.strictObject({
  type: z.literal("steer.queued"),
  text: z.string().min(1).max(1000000),
});

export const ToolReviewed = z.strictObject({
  type: z.literal("tool.reviewed"),
  turnId: TurnId,
  itemId: ItemId,
  verdict: z.enum(["allow", "refuse", "ask"]),
  reason: z.string().min(1).max(1024),
  model: z.string().min(1).max(256),
});

export const ErrorItem = z.strictObject({
  type: z.literal("error"),
  message: z.string().min(1).max(8192),
  code: z.number().int().optional(),
});

export const CommandOutput = z.strictObject({
  type: z.literal("command.output"),
  turnId: TurnId.optional(),
  name: z.string().min(1).max(128),
  text: z.string().min(1).max(65536),
  data: z.unknown().optional(),
});

export const EventItem = z.discriminatedUnion("type", [
  TurnStarted,
  TurnEnded,
  UserMessage,
  AssistantMessage,
  Reasoning,
  ToolCall,
  ToolResult,
  ToolReviewed,
  AskOpened,
  AskResolved,
  ActionHeld,
  HeldAnswered,
  Verifier,
  Compaction,
  SkillOpened,
  SessionUpdated,
  ModeChanged,
  ModelChanged,
  SteerQueued,
  CommandOutput,
  ErrorItem,
]);
export type EventItem = z.infer<typeof EventItem>;

export const EventParams = z.strictObject({
  sessionId: SessionId,
  cursor: Cursor,
  at: z.string().min(1).max(128),
  item: EventItem,
});

export const DeltaParams = z.strictObject({
  sessionId: SessionId,
  turnId: TurnId,
  itemId: ItemId,
  stream: z.enum(["text", "reasoning", "tool_output"]),
  chunk: z.string(),
});

export const ExportChunkParams = z.strictObject({
  sessionId: SessionId,
  exportId: z.string().min(1).max(256),
  chunk: z.string(),
  index: z.number().int().min(0).optional(),
});

export const ExportDoneParams = z.strictObject({
  sessionId: SessionId,
  exportId: z.string().min(1).max(256),
  chunks: z.number().int().min(0).optional(),
});

export const ClientAttachedParams = z.strictObject({
  clientId: ClientId,
  kind: ClientKind,
});

export const ClientDetachedParams = z.strictObject({
  clientId: ClientId,
  kind: ClientKind,
});
