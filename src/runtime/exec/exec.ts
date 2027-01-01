import type { ChildProcess } from "node:child_process";
import type { DaemonClient } from "../../client/types.ts";
import { sanitizeText } from "../../client/sanitize.ts";
import { scrubSecretValuesOnlyWithFlag } from "../../core/scrub.ts";
import { readCredentialFile, type Credential } from "../../daemon/auth/credential.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import { connectDaemon } from "../daemon-connect.ts";
import { parseExecArgs, type ExecOptions } from "./args.ts";
import { settleHeld } from "./held.ts";
import { checkFinalAnswer, loadOutputSchema, outputSchemaInstruction, type OutputSchema } from "./output-schema.ts";

export const EXIT_CODES = { SUCCESS: 0, FAILED: 1, NEEDS_APPROVAL: 2, ERROR: 3 } as const;

export interface ExecIO {
  stdout(data: string): void;
  stderr(data: string): void;
}

function cleanOutputText(text: string): string {
  return scrubSecretValuesOnlyWithFlag(sanitizeText(text)).out;
}

function plainIo(io: ExecIO, rawStdout: boolean): ExecIO {
  return {
    stdout: (d) => io.stdout(rawStdout ? d : cleanOutputText(d)),
    stderr: (d) => io.stderr(cleanOutputText(d)),
  };
}

type AskAction = "continue" | "stop";

async function handleAsk(
  client: DaemonClient,
  sessionId: string,
  item: Record<string, unknown>,
  opts: ExecOptions,
  io: ExecIO,
): Promise<AskAction> {
  const kind = typeof item["kind"] === "string" ? item["kind"] : "?";
  const title = typeof item["title"] === "string" ? item["title"] : "";
  const askId = typeof item["askId"] === "string" ? item["askId"] : "?";
  io.stderr(`ask ${kind}: ${title}\n`);
  const stop = (): AskAction => {
    io.stderr(`needs approval: ${sessionId} ${askId} ${title}\n`);
    return "stop";
  };
  if (opts.approve === "none") return stop();
  if (opts.approve === "tools" && kind !== "tool" && kind !== "amendment" && kind !== "verification") return stop();
  const argHash = typeof item["argHash"] === "string" ? item["argHash"] : "";
  try {
    const res = await client.request<{ accepted: boolean }>("approvals.respond", {
      sessionId,
      askId,
      argHash,
      decision: opts.approve === "deny" ? "deny" : "once",
      autoApprovedBy: "exec-policy",
    });
    if (res.accepted !== true) return stop();
    return "continue";
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    if (code === ERROR_CODES.forbidden_scope) {
      io.stderr(`human approval required: ask ${askId} (${title || kind}) needs a human answer; leaving the turn paused\n`);
    }
    return stop();
  }
}

export function deniedStderrLine(item: Record<string, unknown> | null | undefined): string | null {
  if (!item || item["type"] !== "ask.resolved" || item["decision"] !== "denied") return null;
  if (typeof item["reason"] !== "string" || item["reason"].length === 0) return null;
  return `denied: ${cleanOutputText(String(item["reason"]))}\n`;
}

async function finishTurn(
  client: DaemonClient,
  sessionId: string,
  turnId: string,
  opts: ExecOptions,
  io: ExecIO,
  schema: OutputSchema | null,
): Promise<number> {
  const feed = client.notifications()[Symbol.asyncIterator]();
  const next = async (): Promise<Record<string, unknown>> => {
    for (;;) {
      const { value: n, done } = await feed.next();
      if (done) throw new Error("exec: daemon closed the connection");
      if (n.method !== "event") continue;
      const params = n.params as { sessionId?: unknown; item?: unknown };
      if (params.sessionId !== sessionId) continue;
      const item = params.item as Record<string, unknown> | null | undefined;
      if (!item || typeof item["type"] !== "string") continue;
      if (opts.json) io.stdout(`${JSON.stringify({ method: "event", params: n.params })}\n`);
      const denied = deniedStderrLine(item);
      if (denied !== null && !opts.json) io.stderr(denied);
      return item;
    }
  };
  const answerAsk = async (item: Record<string, unknown>): Promise<boolean> => (await handleAsk(client, sessionId, item, opts, io)) === "continue";
  const code = await mainTurn(turnId, opts, io, schema, next, answerAsk);
  // A failed turn's calls are still listed, but nothing more is approved for it.
  const approve = code === EXIT_CODES.SUCCESS ? opts.approve : "none";
  if (code === EXIT_CODES.NEEDS_APPROVAL) return code;
  const settled = await settleHeld({ client, sessionId, approve, io, next, answerAsk });
  return code === EXIT_CODES.SUCCESS && !settled ? EXIT_CODES.NEEDS_APPROVAL : code;
}

async function mainTurn(
  turnId: string,
  opts: ExecOptions,
  io: ExecIO,
  schema: OutputSchema | null,
  next: () => Promise<Record<string, unknown>>,
  answerAsk: (item: Record<string, unknown>) => Promise<boolean>,
): Promise<number> {
  let lastAnswer = "";
  for (;;) {
    const item = await next();
    if (item["turnId"] !== turnId) continue;
    if (item["type"] === "assistant_message") {
      if (typeof item["text"] === "string") lastAnswer = item["text"];
    } else if (item["type"] === "tool_call") {
      io.stderr(`tool ${String(item["tool"] ?? "?")}: ${String(item["title"] ?? "")}\n`);
    } else if (item["type"] === "tool.reviewed") {
      if (!opts.json) io.stderr(`reviewer: ${String(item["verdict"] ?? "?")} — ${String(item["reason"] ?? "")}\n`);
    } else if (item["type"] === "ask.opened") {
      if (!(await answerAsk(item))) return EXIT_CODES.NEEDS_APPROVAL;
    } else if (item["type"] === "turn.ended") {
      const status = item["status"];
      if (status === "succeeded" || status === "done_unverified") {
        io.stderr(`turn ${String(status)}\n`);
        if (schema) {
          const checked = checkFinalAnswer(schema, lastAnswer);
          if (!checked.ok) {
            io.stderr(`output schema mismatch:\n${checked.errors.map((e) => `  ${e}`).join("\n")}\n`);
            return EXIT_CODES.FAILED;
          }
          if (!opts.json) io.stdout(`${JSON.stringify(checked.value)}\n`);
          return EXIT_CODES.SUCCESS;
        }
        if (!opts.json && lastAnswer.length > 0) io.stdout(`${lastAnswer}\n`);
        return EXIT_CODES.SUCCESS;
      }
      if (status === "failed" || status === "interrupted" || status === "paused") {
        io.stderr(`turn ${String(status)}\n`);
        return EXIT_CODES.FAILED;
      }
    }
  }
}

async function finishHandled(
  client: DaemonClient,
  sessionId: string,
  opts: ExecOptions,
  io: ExecIO,
): Promise<number> {
  for await (const n of client.notifications()) {
    if (n.method !== "event") continue;
    const params = n.params as { sessionId?: unknown; item?: unknown };
    if (params.sessionId !== sessionId) continue;
    const item = params.item as Record<string, unknown> | null | undefined;
    if (!item || item["type"] !== "command.output") continue;
    if (opts.json) io.stdout(`${JSON.stringify({ method: "event", params: n.params })}\n`);
    else if (typeof item["text"] === "string") io.stdout(`${item["text"]}\n`);
    return EXIT_CODES.SUCCESS;
  }
  throw new Error("exec: daemon closed the connection");
}

export async function runExec(args: string[], io: ExecIO): Promise<number> {
  const raw = io;
  io = plainIo(raw, false);
  let opts: ExecOptions;
  let schema: OutputSchema | null;
  let credential: Credential | undefined;
  try {
    opts = parseExecArgs(args);
    io = plainIo(raw, opts.json);
    schema = opts.outputSchema !== undefined ? loadOutputSchema(opts.outputSchema) : null;
    if (opts.credential !== undefined) {
      try {
        credential = readCredentialFile(opts.credential);
      } catch (e) {
        io.stderr(`error: cannot load credential file ${opts.credential}: ${e instanceof Error ? e.message : String(e)}\n`);
        return EXIT_CODES.ERROR;
      }
    }
  } catch (e) {
    io.stderr(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_CODES.ERROR;
  }
  let client: DaemonClient | null = null;
  const childRef: { child: ChildProcess | null } = { child: null };
  let sessionId: string | null = null;
  let onSigint: (() => void) | null = null;
  try {
    client = await connectDaemon(
      opts.stateDir,
      opts.noDaemon,
      credential,
      (c) => {
        childRef.child = c;
      },
      undefined,
      (message) => {
        io.stderr(`${message}\n`);
      },
    );
    const created = await client.request<{ session: { sessionId: string } }>("sessions.create", {
      projectRoot: opts.projectRoot,
      mode: opts.mode,
      attended: false,
      ...(opts.model !== undefined ? { model: opts.model } : {}),
    });
    sessionId = created.session.sessionId;
    await client.request("sessions.subscribe", { sessionId });
    const active: DaemonClient = client;
    const id = sessionId;
    onSigint = (): void => {
      void active.request("turn.interrupt", { sessionId: id }).catch(() => undefined);
    };
    process.once("SIGINT", onSigint);
    const prompted = await client.request<{ disposition: string; turnId?: unknown }>("prompt", {
      sessionId,
      text: schema ? `${opts.prompt}\n\n${outputSchemaInstruction(schema)}` : opts.prompt,
    });
    if (prompted.disposition === "handled") return await finishHandled(client, sessionId, opts, io);
    if (prompted.disposition !== "started" || typeof prompted.turnId !== "string") {
      throw new Error("exec: daemon returned an unexpected prompt result");
    }
    return await finishTurn(client, sessionId, prompted.turnId, opts, io, schema);
  } catch (e) {
    io.stderr(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    return EXIT_CODES.ERROR;
  } finally {
    if (onSigint) {
      try {
        process.off("SIGINT", onSigint);
      } catch {}
    }
    if (client && sessionId) {
      try {
        await client.request("hooks.waitNotify", { sessionId });
      } catch {}
    }
    if (client) {
      try {
        await client.close();
      } catch {}
    }
    if (childRef.child) {
      try {
        childRef.child.kill();
      } catch {}
    }
  }
}
