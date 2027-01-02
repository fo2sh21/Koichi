import { appendEvent } from "../../core/event-log.ts";
import { loggedPath, rebuildHeldArgs, type HeldArgsRecipe } from "../../gateway/held-args.ts";
import { callStateDigest } from "../../gateway/review/state-digest.ts";
import { parseOutsideItemRef } from "../../graph/engine/outside-open-ask.ts";
import { runGraph } from "../../graph/executor.ts";
import type { GraphExecutorOptions } from "../../graph/engine/types.ts";
import { buildDirectGraph } from "../../graph/nodes.ts";
import { hashFileSync } from "../../tools/read-set.ts";
import { isHeldHookQuestion, readHeld, wireHeldId, type HeldCall } from "./held-log.ts";
import type { ActiveTurn, SessionRecord } from "./store.ts";
import { logTurnEnded, readProposalArgs, settleTurn, turnExecBase, type SessionDeps } from "./turns.ts";

/** Null when the stored call no longer matches what was held. */
export function exactArgs(deps: SessionDeps, call: HeldCall): unknown {
  const recipe: HeldArgsRecipe = {
    argsFrom: call.payload["argsFrom"] === "staged" ? "staged" : call.payload["argsFrom"] === "home" ? "home" : "log",
    exactHash: String(call.payload["exactHash"]),
  };
  return rebuildHeldArgs(recipe, readProposalArgs(deps.db, call.proposalId)?.args, call.proposalId, deps.stateDir);
}

function stateUnchanged(call: HeldCall, args: unknown, base: GraphExecutorOptions, abs: string | undefined): boolean {
  const digest = callStateDigest({
    tool: call.tool,
    args,
    abs,
    scope: {
      projectRoot: base.projectRoot ?? "",
      allowedRoots: base.outsideRootPolicy?.allowedRoots ?? [],
      ...(base.stateDir ? { stateDir: base.stateDir } : {}),
    },
  });
  return digest === call.payload["stateDigest"];
}

/** Carries out the oldest approved call when the session is idle. True when a run was started; its end starts the next. */
function runNextHeld(deps: SessionDeps, session: SessionRecord): boolean {
  while (!session.turn && !session.busy) {
    const call = readHeld(deps.db, session.sessionId).find((c) => c.answer?.decision === "yes" && c.startedIn === undefined && !isHeldHookQuestion(c));
    if (!call) return false;
    const args = exactArgs(deps, call);
    if (args === null) {
      appendEvent(deps.db, session.sessionId, "held.started", { heldId: call.id, runId: null, reason: "the stored call no longer matches what was shown" }, { actor: "kernel" });
      continue;
    }
    startHeld(deps, session, call, args);
    return true;
  }
  return false;
}

function startHeld(deps: SessionDeps, session: SessionRecord, call: HeldCall, args: unknown): void {
  const base = turnExecBase(deps, session, { newTurn: true });
  const abs = typeof call.payload["abs"] === "string" ? loggedPath(call.payload["abs"]) : undefined;
  const same = stateUnchanged(call, args, base, abs);
  const hash = same && abs !== undefined ? hashFileSync(abs) : null;
  const { runId } = deps.sessions.beginTurn(session.sessionId, { fileOp: true });
  // Written before the call runs: after a crash it is reported as interrupted, never run twice.
  appendEvent(deps.db, session.sessionId, "held.started", { heldId: call.id, runId }, { actor: "kernel" });
  const controller = new AbortController();
  const isMcpServerCard = parseOutsideItemRef(call.payload["outsideItem"])?.kind === "mcp-server";
  const turn: ActiveTurn = {
    runId,
    controller,
    phase: "running",
    ...(typeof call.answer?.clientId === "string" ? { clientId: call.answer.clientId } : {}),
    pendingAsk: null,
    execBase: {
      ...base,
      turnCheckpoint: true,
      enforceReadSet: true,
      holdAsks: () => true,
      heldReplay:
        same && !isMcpServerCard
          ? { approvalId: `held:${session.sessionId}:${wireHeldId(call.id)}`, amendment: call.askKind === "amendment" }
          : {},
      ...(hash !== null && abs !== undefined ? { seedReadSet: { [abs]: hash } } : {}),
    },
    settled: Promise.resolve(),
  };
  session.turn = turn;
  turn.settled = Promise.resolve().then(async () => {
    try {
      const manifest = buildDirectGraph({ id: runId, tool: call.tool, args: args as Record<string, unknown>, verify: { verifierKind: "effects_hash" } });
      const outcome = await runGraph(deps.db, runId, manifest, {
        ...turn.execBase,
        signal: controller.signal,
        stoppedByProgram: () => turn.stoppedByProgram,
      });
      settleTurn(deps, session, runId, outcome);
    } catch (e) {
      console.error(`approved call failed to run for ${session.sessionId}: ${e instanceof Error ? e.message : String(e)}`);
      if (session.turn?.runId !== runId) return;
      try {
        logTurnEnded(deps, session, runId, "error");
      } catch {
      } finally {
        session.turn = null;
      }
    }
  });
}

/** Approved calls come before queued messages, so the next turn sees what they did. */
export function drainHeld(deps: SessionDeps, session: SessionRecord): boolean {
  try {
    return runNextHeld(deps, session);
  } catch (e) {
    console.error(`approved calls could not start for ${session.sessionId}: ${e instanceof Error ? e.message : String(e)}`);
    return session.turn !== null;
  }
}
