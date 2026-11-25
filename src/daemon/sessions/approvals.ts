import { resumeGraph } from "../../graph/executor.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import { jsonRpcError } from "../dispatch.ts";
import { requireSession, settleTurn, type SessionDeps } from "./turns.ts";

export interface ApprovalAnswer {
  sessionId: string;
  askId: string;
  argHash: string;
  decision: "once" | "run" | "project" | "deny";
  reason?: string;
}

export interface AskUserAnswer {
  sessionId: string;
  askId: string;
  answer: string;
}

async function resumeWaitingTurn(
  deps: SessionDeps,
  sessionId: string,
  resumeOpts: {
    humanApprovalId?: string;
    approveAmendment?: true;
    grantScope?: "run";
    denyAsk?: true;
    answer?: unknown;
  },
): Promise<{ runId: string }> {
  const session = requireSession(deps, sessionId);
  const turn = session.turn;
  if (!turn || turn.phase !== "waiting") {
    throw jsonRpcError(ERROR_CODES.invalid_state, `no turn is waiting for session ${sessionId}`);
  }
  turn.phase = "resuming";
  try {
    const outcome = await resumeGraph(deps.db, turn.runId, {
      ...turn.execBase,
      signal: turn.controller.signal,
      ...resumeOpts,
    });
    settleTurn(deps, session, turn.runId, outcome);
    return { runId: turn.runId };
  } catch (err) {
    if (session.turn?.runId === turn.runId) session.turn.phase = "waiting";
    throw err;
  }
}

export async function respondApproval(
  deps: SessionDeps,
  params: ApprovalAnswer,
  connectionId: string,
): Promise<{ accepted: boolean; outcome?: "already_answered" | "stale" }> {
  const session = requireSession(deps, params.sessionId);
  if (session.answeredAsks.has(params.askId)) return { accepted: false, outcome: "already_answered" };
  const pend = session.turn?.phase === "waiting" ? session.turn.pendingAsk : null;
  if (!pend || params.askId !== pend.askId || params.argHash !== pend.argHash) {
    return { accepted: false, outcome: "stale" };
  }
  if (pend.kind !== "tool" && pend.kind !== "amendment") return { accepted: false, outcome: "stale" };
  if (params.decision === "project") {
    throw jsonRpcError(ERROR_CODES.invalid_state, "project grants need the policy file");
  }
  session.answeredAsks.add(params.askId);
  await resumeWaitingTurn(deps, params.sessionId, {
    ...(params.decision === "deny"
      ? { denyAsk: true as const }
      : {
          humanApprovalId: `daemon:${connectionId}:${params.askId}`,
          ...(pend.kind === "amendment" ? { approveAmendment: true as const } : {}),
        }),
    ...(params.decision === "run" ? { grantScope: "run" as const } : {}),
  });
  return { accepted: true };
}

export async function respondAskUser(
  deps: SessionDeps,
  params: AskUserAnswer,
): Promise<{ accepted: boolean; outcome?: "already_answered" | "stale" }> {
  const session = requireSession(deps, params.sessionId);
  if (session.answeredAsks.has(params.askId)) return { accepted: false, outcome: "already_answered" };
  const pend = session.turn?.phase === "waiting" ? session.turn.pendingAsk : null;
  if (!pend || params.askId !== pend.askId || pend.kind !== "ask_user") {
    return { accepted: false, outcome: "stale" };
  }
  session.answeredAsks.add(params.askId);
  await resumeWaitingTurn(deps, params.sessionId, { answer: params.answer });
  return { accepted: true };
}
