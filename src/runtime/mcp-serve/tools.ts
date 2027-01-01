import { McpServer, type ToolErrorResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { Session } from "../../protocol/common.ts";
import { KOICHI_VERSION } from "../version.ts";
import type { DaemonConnection } from "./daemon.ts";
import {
  answerHeld,
  answerQuestion,
  checkRun,
  listSessions,
  readSession,
  sendMessage,
  startRun,
  stopRun,
  type AnswerHeldOutput,
  type AnswerOutput,
  type ReadSessionOutput,
  type SessionListOutput,
  type StateOutput,
} from "./session-tools.ts";
import { runSettings, SETTINGS_ACTIONS, type SettingsInput, type SettingsOutput } from "./settings-tool.ts";

const DECISIONS = ["once", "run", "session", "session_grant", "always", "deny"] as const;
const WAIT_SECONDS = z.number().min(0).max(50).optional();

const ChangedFileOut = z.object({
  path: z.string(),
  added: z.number().int().min(0),
  removed: z.number().int().min(0),
});

const QuestionOut = z.object({
  askId: z.string(),
  kind: z.string(),
  title: z.string(),
  text: z.string(),
  tool: z.string().optional(),
  diffPreview: z.string().optional(),
  reason: z.string().optional(),
  argHash: z.string().optional(),
  decisions: z.array(z.enum(DECISIONS)).optional(),
  options: z.array(z.string()).optional(),
});

const HeldOut = z.object({
  heldId: z.string(),
  title: z.string(),
  text: z.string(),
  tool: z.string(),
  reason: z.string(),
  argHash: z.string(),
  humanOnly: z.boolean(),
  irreversible: z.boolean().optional(),
  recheck: z.boolean().optional(),
  detail: z.string(),
  state: z.enum(["waiting", "approved", "running"]),
});

const StateOut = z.object({
  sessionId: z.string(),
  state: z.enum(["running", "needs_answer", "finished", "stopped", "failed", "idle"]),
  answer: z.string().optional(),
  reason: z.string().optional(),
  checks: z.enum(["passed", "not_verified", "failed"]).optional(),
  changedFiles: z.array(ChangedFileOut).optional(),
  changedFilesTotal: z.number().int().optional(),
  questions: z.array(QuestionOut).optional(),
  held: z.array(HeldOut).optional(),
  costUsd: z.number().optional(),
  steered: z.boolean().optional(),
});

const AnswerOut = z.object({ sessionId: z.string(), askId: z.string(), accepted: z.literal(true) });
const AnswerHeldOut = z.object({ sessionId: z.string(), heldId: z.string(), accepted: z.literal(true) });
const StopOut = z.object({ sessionId: z.string(), stopped: z.literal(true) });
const ListOut = z.object({ sessions: z.array(Session) });
const ReadOut = z.object({
  sessionId: z.string(),
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string(), turnId: z.string() })),
  nextCursor: z.number().int().min(0).optional(),
});
const SettingsOut = z.object({ action: z.enum(SETTINGS_ACTIONS), result: z.unknown() });

const PickSkillRef = z.object({
  name: z.string().min(1),
  layer: z.enum(["user", "project"]).optional(),
  hash: z.string().min(1).optional(),
});

const SettingsIn = z.object({
  action: z.enum(SETTINGS_ACTIONS),
  sessionId: z.string().optional(),
  path: z.string().optional(),
  projectRoot: z.string().optional(),
  kind: z.enum(["hook", "mcp-server", "skill", "guide", "language-server"]).optional(),
  name: z.string().optional(),
  hash: z.string().optional(),
  mode: z.enum(["plan", "build", "smart", "auto"]).optional(),
  confirm: z.boolean().optional(),
  model: z.string().optional(),
  effort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
  use: z.enum(["automatic", "manual", "off"]).optional(),
  pinned: z.boolean().optional(),
  layer: z.enum(["user", "project"]).optional(),
  winner: PickSkillRef.optional(),
  loser: PickSkillRef.optional(),
  grantEventId: z.string().optional(),
  id: z.string().optional(),
});

function ok<T extends object>(value: T): { content: { type: "text"; text: string }[]; structuredContent: T } {
  return { content: [{ type: "text", text: JSON.stringify(value) }], structuredContent: value };
}

function toolError(e: unknown): ToolErrorResult {
  return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] };
}

async function guarded<T extends object>(fn: () => Promise<T>): Promise<ReturnType<typeof ok<T>> | ToolErrorResult> {
  try {
    return ok(await fn());
  } catch (e) {
    return toolError(e);
  }
}

export function createKoichiMcpServer(connection: DaemonConnection): McpServer {
  const server = new McpServer(
    { name: "koichi", version: KOICHI_VERSION },
    {
      logger: {
        debug: () => undefined,
        warn: (...args: unknown[]) => process.stderr.write(`${args.map(String).join(" ")}\n`),
      },
    },
  );
  server.registerTool(
    "start_run",
    {
      description: "Start a Koichi run in a project folder and wait for it to finish or ask a question.",
      inputSchema: z.object({
        prompt: z.string().min(1),
        projectRoot: z.string().min(1),
        mode: z.enum(["plan", "build", "smart", "auto"]).optional(),
        model: z.string().min(1).optional(),
        waitSeconds: WAIT_SECONDS,
      }),
      outputSchema: StateOut,
    },
    async (args, ctx) =>
      await guarded(async (): Promise<StateOutput> => await startRun(connection, args, ctx.mcpReq.signal)),
  );
  server.registerTool(
    "send_message",
    {
      description: "Send a message to a session; steers a running turn.",
      inputSchema: z.object({
        sessionId: z.string().min(1),
        text: z.string().min(1),
        waitSeconds: WAIT_SECONDS,
      }),
      outputSchema: StateOut,
    },
    async (args, ctx) => await guarded(async (): Promise<StateOutput> => await sendMessage(connection, args, ctx.mcpReq.signal)),
  );
  server.registerTool(
    "check_run",
    {
      description: "Check a session's current run; waits while it runs.",
      inputSchema: z.object({ sessionId: z.string().min(1), waitSeconds: WAIT_SECONDS }),
      outputSchema: StateOut,
    },
    async (args, ctx) => await guarded(async (): Promise<StateOutput> => await checkRun(connection, args, ctx.mcpReq.signal)),
  );
  server.registerTool(
    "answer",
    {
      description: "Answer an open question from start_run, send_message or check_run.",
      inputSchema: z.object({
        sessionId: z.string().min(1),
        askId: z.string().min(1),
        argHash: z.string().optional(),
        decision: z.enum(DECISIONS).optional(),
        answer: z.string().optional(),
        reason: z.string().optional(),
      }),
      outputSchema: AnswerOut,
    },
    async (args) => await guarded(async (): Promise<AnswerOutput> => await answerQuestion(connection, args)),
  );
  server.registerTool(
    "answer_held",
    {
      description: "Answer a held action shown by check_run.",
      inputSchema: z.object({
        sessionId: z.string().min(1),
        heldId: z.string().min(1),
        argHash: z.string().min(1),
        decision: z.enum(["yes", "no"]),
        reason: z.string().optional(),
      }),
      outputSchema: AnswerHeldOut,
    },
    async (args) => await guarded(async (): Promise<AnswerHeldOutput> => await answerHeld(connection, args)),
  );
  server.registerTool(
    "stop_run",
    {
      description: "Stop the current run in a session.",
      inputSchema: z.object({ sessionId: z.string().min(1) }),
      outputSchema: StopOut,
    },
    async (args) => await guarded(async (): Promise<{ sessionId: string; stopped: true }> => await stopRun(connection, args)),
  );
  server.registerTool(
    "list_sessions",
    {
      description: "List recent sessions, optionally for one project folder.",
      inputSchema: z.object({ projectRoot: z.string().min(1).optional(), limit: z.number().int().min(1).max(1000).optional() }),
      outputSchema: ListOut,
    },
    async (args) => await guarded(async (): Promise<SessionListOutput> => await listSessions(connection, args)),
  );
  server.registerTool(
    "read_session",
    {
      description: "Read a session's conversation, oldest first, in pages.",
      inputSchema: z.object({
        sessionId: z.string().min(1),
        cursor: z.union([z.number().int().min(0), z.string()]).optional(),
        limit: z.number().int().min(1).max(1000).optional(),
      }),
      outputSchema: ReadOut,
    },
    async (args) => await guarded(async (): Promise<ReadSessionOutput> => await readSession(connection, args)),
  );
  server.registerTool(
    "settings",
    {
      description: "Do a permitted settings action: folders, outside items, mode, model, skills, permissions or ledger.",
      inputSchema: SettingsIn,
      outputSchema: SettingsOut,
    },
    async (args) => await guarded(async (): Promise<SettingsOutput> => await runSettings(connection, args as SettingsInput)),
  );
  return server;
}
