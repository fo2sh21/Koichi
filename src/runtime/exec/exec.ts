import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { connectLocal, connectStreams, requireLocalCredential } from "../../client/transports.ts";
import { ClientRpcError, type ClientInfo, type DaemonClient } from "../../client/types.ts";
import { defaultStateDir } from "../../core/state-dir.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import { readCredentialFile, type Credential } from "../../daemon/auth/credential.ts";
import { readDaemonEndpoint } from "../../daemon/endpoint.ts";
import { parseExecArgs, type ExecOptions } from "./args.ts";
import { checkFinalAnswer, loadOutputSchema, outputSchemaInstruction, type OutputSchema } from "./output-schema.ts";

export const EXIT_CODES = { SUCCESS: 0, FAILED: 1, NEEDS_APPROVAL: 2, ERROR: 3 } as const;

export interface ExecIO {
  stdout(data: string): void;
  stderr(data: string): void;
}

const CLI_PATH = fileURLToPath(new URL("../cli.ts", import.meta.url));
const CLIENT_INFO: ClientInfo = { name: "koichi-exec", version: "0.0.0", kind: "agent" };

function rethrowAuthError(e: unknown): void {
  if (e instanceof ClientRpcError && e.code !== ERROR_CODES.not_found) throw e;
}

async function connectDaemon(
  stateDir: string | undefined,
  noDaemon: boolean,
  credential: Credential | undefined,
  onChild: (child: ChildProcess) => void,
): Promise<DaemonClient> {
  if (noDaemon) {
    const child = spawn(process.execPath, [CLI_PATH, "serve", "--stdio", "--state-dir", stateDir ?? defaultStateDir()], {
      stdio: ["pipe", "pipe", "ignore"],
    });
    child.on("error", () => undefined);
    onChild(child);
    if (!child.stdout || !child.stdin) {
      try {
        child.kill();
      } catch {}
      throw new Error("exec: failed to start private daemon");
    }
    if (credential !== undefined) {
      return connectStreams(child.stdout, child.stdin, CLIENT_INFO, { credential });
    }
    const resolved = stateDir ?? defaultStateDir();
    return connectStreams(child.stdout, child.stdin, CLIENT_INFO, {
      credential: () => requireLocalCredential(resolved),
    });
  }
  if (credential !== undefined) {
    return connectLocal({ stateDir, credential }, CLIENT_INFO);
  }
  try {
    return await connectLocal({ stateDir }, CLIENT_INFO);
  } catch (e) {
    rethrowAuthError(e);
  }
  const child = spawn(
    process.execPath,
    [CLI_PATH, "serve", "--state-dir", stateDir ?? defaultStateDir(), "--idle-exit-ms", "60000"],
    { detached: true, stdio: "ignore" },
  );
  child.on("error", () => undefined);
  child.unref();
  const deadline = Date.now() + 10000;
  for (;;) {
    if (readDaemonEndpoint(stateDir) !== null) {
      try {
        return await connectLocal({ stateDir }, CLIENT_INFO);
      } catch (e) {
        rethrowAuthError(e);
      }
    }
    if (Date.now() >= deadline) throw new Error("exec: could not connect to daemon");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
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
    });
    if (res.accepted !== true) return stop();
    return "continue";
  } catch {
    return stop();
  }
}

async function finishTurn(
  client: DaemonClient,
  sessionId: string,
  turnId: string,
  opts: ExecOptions,
  io: ExecIO,
  schema: OutputSchema | null,
): Promise<number> {
  let lastAnswer = "";
  for await (const n of client.notifications()) {
    if (n.method !== "event") continue;
    const params = n.params as { sessionId?: unknown; item?: unknown };
    if (params.sessionId !== sessionId) continue;
    const item = params.item as Record<string, unknown> | null | undefined;
    if (!item || typeof item["type"] !== "string") continue;
    if (opts.json) io.stdout(`${JSON.stringify({ method: "event", params: n.params })}\n`);
    if (item["turnId"] !== turnId) continue;
    if (item["type"] === "assistant_message") {
      if (typeof item["text"] === "string") lastAnswer = item["text"];
    } else if (item["type"] === "tool_call") {
      io.stderr(`tool ${String(item["tool"] ?? "?")}: ${String(item["title"] ?? "")}\n`);
    } else if (item["type"] === "ask.opened") {
      if ((await handleAsk(client, sessionId, item, opts, io)) === "stop") return EXIT_CODES.NEEDS_APPROVAL;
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
  throw new Error("exec: daemon closed the connection");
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
  let opts: ExecOptions;
  let schema: OutputSchema | null;
  let credential: Credential | undefined;
  try {
    opts = parseExecArgs(args);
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
    client = await connectDaemon(opts.stateDir, opts.noDaemon, credential, (c) => {
      childRef.child = c;
    });
    const created = await client.request<{ session: { sessionId: string } }>("sessions.create", {
      projectRoot: opts.projectRoot,
      mode: opts.mode,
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
