import { ERROR_CODES } from "../protocol/errors.ts";
import { FilesWriteParams } from "../protocol/files.ts";
import { buildDirectGraph } from "../graph/nodes.ts";
import { runGraph, type GraphRunOutcome } from "../graph/executor.ts";
import type { ConnectionContext } from "./connection.ts";
import type { DispatcherOptions } from "./dispatch.ts";
import { checkReadPath } from "../tools/read_file.ts";
import { clientReadHash } from "./client-reads.ts";
import { jsonRpcError } from "./sessions/errors.ts";
import type { ActiveTurn } from "./sessions/store.ts";
import { assertNotBusy, logTurnEnded, requireSession, settleTurn, turnExecBase, type SessionDeps } from "./sessions/turns.ts";
import { countActiveGraphRuns } from "./runs-methods.ts";
import { activeTurnCount, assertRunLimit } from "./run-limit.ts";

function askError(askId: string): Error {
  return Object.assign(jsonRpcError(ERROR_CODES.invalid_state, `awaiting approval ${askId}`), { data: { askId } });
}

function resultPath(outcome: GraphRunOutcome, requestedPath: string): string {
  for (const e of outcome.events) {
    if (e.kind !== "tool.result") continue;
    try {
      const rec = JSON.parse(e.payload) as { ok?: unknown; output?: unknown };
      if (rec.ok !== true) continue;
      const outPath = (rec.output as { path?: unknown } | null)?.path;
      if (typeof outPath === "string" && outPath.length > 0) return outPath.replace(/\\/g, "/");
    } catch {
      continue;
    }
  }
  return requestedPath.replace(/\\/g, "/");
}

export async function handleFilesWrite(
  params: unknown,
  ctx: ConnectionContext,
  deps: SessionDeps,
  opts: DispatcherOptions,
): Promise<unknown> {
  const parsed = FilesWriteParams.safeParse(params);
  if (!parsed.success) throw jsonRpcError(ERROR_CODES.invalid_params, `invalid files.write params: ${parsed.error.message}`);
  const session = requireSession(deps, parsed.data.sessionId);
  assertNotBusy(session);
  if (session.turn) throw jsonRpcError(ERROR_CODES.invalid_state, `turn ${session.turn.runId} is running`);
  if (ctx.client?.maxRuns !== undefined) {
    const clientId = ctx.client.clientId;
    assertRunLimit(ctx.client, activeTurnCount(deps.sessions, clientId) + countActiveGraphRuns(opts.db, clientId));
  }
  const checked = checkReadPath({ path: parsed.data.path }, session.projectRoot, { stateDir: deps.stateDir });
  const seenHash = "abs" in checked ? clientReadHash(deps.db, session.sessionId, ctx, checked.abs) : undefined;
  const begun = deps.sessions.beginTurn(session.sessionId, { fileOp: true });
  const runId = begun.runId;
  const manifest = buildDirectGraph({
    id: runId,
    tool: "write_file",
    args: { path: parsed.data.path, content: parsed.data.content },
  });
  const controller = new AbortController();
  const turn: ActiveTurn = {
    runId,
    controller,
    phase: "running",
    ...(ctx.client !== null ? { clientId: ctx.client.clientId } : {}),
    pendingAsk: null,
    execBase: { ...turnExecBase(deps, session, { newTurn: true }), turnCheckpoint: true, enforceReadSet: true, approvePlan: true },
    settled: Promise.resolve(),
  };
  session.turn = turn;
  const task: Promise<unknown> = (async (): Promise<unknown> => {
    let outcome: GraphRunOutcome;
    try {
      outcome = await runGraph(deps.db, runId, manifest, {
        ...turn.execBase,
        ...(seenHash !== undefined && "abs" in checked ? { seedReadSet: { [checked.abs]: seenHash } } : {}),
        signal: controller.signal,
        stoppedByProgram: () => turn.stoppedByProgram,
      });
    } catch (e) {
      if (session.turn?.runId === runId) {
        try {
          logTurnEnded(deps, session, runId, "error");
        } catch {
        } finally {
          session.turn = null;
        }
      }
      throw e instanceof Error ? e : jsonRpcError(ERROR_CODES.internal_error, "files.write failed");
    }
    settleTurn(deps, session, runId, outcome);
    if (outcome.status === "paused") {
      const askId = session.turn?.runId === runId ? session.turn.pendingAsk?.askId : undefined;
      if (askId === undefined) throw jsonRpcError(ERROR_CODES.invalid_state, `write not done: ${outcome.pauseReason ?? "paused"}`);
      throw askError(askId);
    }
    if (outcome.status === "succeeded") {
      return { sessionId: session.sessionId, path: resultPath(outcome, parsed.data.path) };
    }
    if (outcome.status === "failed") {
      throw jsonRpcError(ERROR_CODES.forbidden_scope, outcome.reason ?? "write denied");
    }
    throw jsonRpcError(ERROR_CODES.invalid_state, `write ended: ${outcome.status}${outcome.reason ? `: ${outcome.reason}` : ""}`);
  })();
  turn.settled = task.then(
    () => {},
    () => {},
  );
  return task;
}
