import { appendEvent, finishRun } from "../../core/event-log.ts";
import { resumeGraph } from "../../graph/executor.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import type { ConnectionContext } from "../connection.ts";
import { jsonRpcError } from "../dispatch.ts";
import { answererId, buildProvenance, isHumanOnlyAsk, type AnswerProvenance } from "./provenance.ts";
import { extractPendingAsk, requireSession, runStatus, settleTurn, startTurn, type SessionDeps } from "./turns.ts";
import type { SessionRecord } from "./store.ts";

export interface ApprovalAnswer {
  sessionId: string;
  askId: string;
  argHash: string;
  decision: "once" | "run" | "project" | "deny";
  reason?: string;
  via?: string;
  autoApprovedBy?: "exec-policy";
}

export interface AskUserAnswer {
  sessionId: string;
  askId: string;
  answer: string;
  via?: string;
}

type ResumeOpts = {
  humanApprovalId?: string;
  approveAmendment?: true;
  grantScope?: "run";
  denyAsk?: true;
  rejectUnverified?: true;
  answer?: unknown;
};

function resumeWaitingTurn(deps: SessionDeps, session: SessionRecord, askId: string, resumeOpts: ResumeOpts): void {
  const turn = session.turn;
  if (!turn) return;
  turn.phase = "resuming";
  turn.pendingAsk = null;
  turn.settled = (async () => {
    try {
      const outcome = await resumeGraph(deps.db, turn.runId, {
        ...turn.execBase,
        signal: turn.controller.signal,
        ...resumeOpts,
      });
      settleTurn(deps, session, turn.runId, outcome);
    } catch {
      if (session.turn !== turn) return;
      if (runStatus(deps.db, turn.runId) === "paused" && !turn.controller.signal.aborted) {
        session.answeredAsks.delete(askId);
        turn.phase = "waiting";
        turn.pendingAsk = extractPendingAsk(deps.db, turn.runId);
      } else {
        session.turn = null;
      }
    }
  })();
}

function rejectAmendment(deps: SessionDeps, session: SessionRecord, reason: string | undefined): void {
  const turn = session.turn;
  if (!turn) return;
  finishRun(deps.db, turn.runId, "run.failed", { reason: "amendment_rejected", ...(reason ? { note: reason } : {}) }, "failed", {
    actor: "user",
  });
  session.turn = null;
  if (session.steerQueue.length > 0) {
    try {
      startTurn(deps, session.sessionId, "");
    } catch {}
  }
}

function logAnswer(
  deps: SessionDeps,
  runId: string,
  askId: string,
  decision: string,
  provenance: AnswerProvenance,
): void {
  appendEvent(deps.db, runId, "approval.answered", { askId, decision, provenance }, { actor: "user" });
}

function refuseNonHuman(params: { askId: string }, provenance: AnswerProvenance): never {
  throw jsonRpcError(
    ERROR_CODES.forbidden_scope,
    `ask ${params.askId} needs a human answer (provenance: ${provenance.kind ?? "unauthenticated"}${provenance.autoApprovedBy ? ` via ${provenance.autoApprovedBy}` : ""})`,
  );
}

function refuseAnswer(
  deps: SessionDeps,
  session: SessionRecord,
  askId: string,
  outcome: "already_answered" | "stale",
  provenance: AnswerProvenance,
): { accepted: false; outcome: "already_answered" | "stale" } {
  try {
    appendEvent(deps.db, session.turn?.runId ?? session.sessionId, "approval.rejected", { askId, outcome, provenance }, { actor: "user" });
  } catch {}
  return { accepted: false, outcome };
}

export async function respondApproval(
  deps: SessionDeps,
  params: ApprovalAnswer,
  ctx: ConnectionContext,
): Promise<{ accepted: boolean; outcome?: "already_answered" | "stale" }> {
  const session = requireSession(deps, params.sessionId);
  const provenance = buildProvenance(ctx, { via: params.via, autoApprovedBy: params.autoApprovedBy });
  if (session.answeredAsks.has(params.askId)) return refuseAnswer(deps, session, params.askId, "already_answered", provenance);
  const pend = session.turn?.phase === "waiting" ? session.turn.pendingAsk : null;
  if (!pend || params.askId !== pend.askId || params.argHash !== pend.argHash) {
    return refuseAnswer(deps, session, params.askId, "stale", provenance);
  }
  if (pend.kind !== "tool" && pend.kind !== "amendment" && pend.kind !== "verification") {
    return refuseAnswer(deps, session, params.askId, "stale", provenance);
  }
  if (params.decision === "project") {
    throw jsonRpcError(ERROR_CODES.invalid_state, "project grants need the policy file");
  }
  const turn = session.turn;
  if (!turn) return refuseAnswer(deps, session, params.askId, "stale", provenance);
  if (params.decision !== "deny" && isHumanOnlyAsk(pend) && !provenance.human) {
    try {
      appendEvent(deps.db, turn.runId, "approval.rejected", { askId: params.askId, outcome: "needs_human", provenance }, { actor: "user" });
    } catch {}
    refuseNonHuman(params, provenance);
  }
  logAnswer(deps, turn.runId, params.askId, params.decision, provenance);
  session.answeredAsks.add(params.askId);
  if (params.decision === "deny" && pend.kind === "verification") {
    resumeWaitingTurn(deps, session, params.askId, { rejectUnverified: true as const });
    return { accepted: true };
  }
  if (params.decision === "deny" && pend.kind === "amendment") {
    rejectAmendment(deps, session, params.reason);
    return { accepted: true };
  }
  resumeWaitingTurn(deps, session, params.askId, {
    ...(params.decision === "deny"
      ? { denyAsk: true as const }
      : {
          humanApprovalId: answererId(ctx, params.askId),
          ...(pend.kind === "amendment" ? { approveAmendment: true as const } : {}),
        }),
    ...(params.decision === "run" ? { grantScope: "run" as const } : {}),
  });
  return { accepted: true };
}

export async function respondAskUser(
  deps: SessionDeps,
  params: AskUserAnswer,
  ctx: ConnectionContext,
): Promise<{ accepted: boolean; outcome?: "already_answered" | "stale" }> {
  const session = requireSession(deps, params.sessionId);
  const provenance = buildProvenance(ctx, { via: params.via });
  if (session.answeredAsks.has(params.askId)) return refuseAnswer(deps, session, params.askId, "already_answered", provenance);
  const pend = session.turn?.phase === "waiting" ? session.turn.pendingAsk : null;
  if (!pend || params.askId !== pend.askId || pend.kind !== "ask_user") {
    return refuseAnswer(deps, session, params.askId, "stale", provenance);
  }
  const turn = session.turn;
  if (!turn) return refuseAnswer(deps, session, params.askId, "stale", provenance);
  logAnswer(deps, turn.runId, params.askId, "answered", provenance);
  session.answeredAsks.add(params.askId);
  resumeWaitingTurn(deps, session, params.askId, { answer: params.answer });
  return { accepted: true };
}
