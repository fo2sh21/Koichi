import { appendEvent } from "../../core/event-log.ts";
import { approveOutsideItemFromClient, canApproveOutsideItem, type OutsideApproverLike } from "../../graph/engine/outside-open-ask.ts";
import { skillOutsideItemsForProject } from "../../runtime/skills-home.ts";
import { guideOutsideItemsForState } from "../../runtime/guides-home.ts";
import { mcpOutsideItemsForState } from "../../runtime/mcp-home.ts";
import { hookOutsideItemsForProject } from "../../runtime/hooks-home.ts";
import { lspOutsideItemsForProject } from "../../runtime/lsp-home.ts";
import { openAllowedTools } from "../../mcp/allowed.ts";
import { NotAPersonError } from "../../outside/approvals.ts";
import { getTool, type ToolRegistry } from "../../tools/registry.ts";
import type { GrantRecord } from "../../gateway/grants.ts";
import type { PromptOrigin } from "../../graph/engine/types.ts";
import { resumeGraph } from "../../graph/executor.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import type { ConnectionContext } from "../connection.ts";
import { jsonRpcError } from "../dispatch.ts";
import { answererId, buildProvenance, mayAnswerRunCmdAmendment, isHumanOnlyAsk, type AnswerProvenance } from "./provenance.ts";
import { sessionGrantRefused, sessionRepeatRefused } from "./session-allow-rule.ts";
import { ensureTurnExecBase, extractPendingAsk, readProposalArgs, requireSession, runStatus, sessionRegistry, settleTurn, type SessionDeps } from "./turns.ts";
import type { PendingAsk, SessionRecord } from "./store.ts";

export interface ApprovalAnswer {
  sessionId: string;
  askId: string;
  argHash: string;
  decision: "once" | "run" | "session" | "session_grant" | "project" | "always" | "deny";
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
  onRunGrant?: (grant: GrantRecord) => void;
  denyAsk?: true;
  denyReason?: string;
  denyHuman?: boolean;
  rejectUnverified?: true;
  answer?: unknown;
  answerOrigin?: PromptOrigin;
  program?: string;
  outsideApprover?: OutsideApproverLike;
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
        stoppedByProgram: () => turn.stoppedByProgram,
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

const REJECT_WINDOW_MS = 60_000;
const REJECT_BUDGET = 30;
const rejectCounts = new WeakMap<ConnectionContext, { start: number; count: number }>();

export function throttleRejection(deps: SessionDeps, session: SessionRecord, askId: string, provenance: AnswerProvenance, ctx: ConnectionContext): void {
  const now = Date.now();
  let entry = rejectCounts.get(ctx);
  if (!entry || now - entry.start > REJECT_WINDOW_MS) {
    entry = { start: now, count: 0 };
    rejectCounts.set(ctx, entry);
  }
  entry.count++;
  if (entry.count <= REJECT_BUDGET) return;
  if (entry.count === REJECT_BUDGET + 1) {
    try {
      appendEvent(deps.db, session.turn?.runId ?? session.sessionId, "approval.rejected", { askId, outcome: "rate_limited", provenance }, { actor: "user" });
    } catch {}
  }
  throw jsonRpcError(ERROR_CODES.rate_limited, "too many rejected answers; try again later");
}

function refuseAnswer(
  deps: SessionDeps,
  session: SessionRecord,
  askId: string,
  outcome: "already_answered" | "stale",
  provenance: AnswerProvenance,
  ctx: ConnectionContext,
): { accepted: false; outcome: "already_answered" | "stale" } {
  throttleRejection(deps, session, askId, provenance, ctx);
  try {
    appendEvent(deps.db, session.turn?.runId ?? session.sessionId, "approval.rejected", { askId, outcome, provenance }, { actor: "user" });
  } catch {}
  return { accepted: false, outcome };
}

type Proposal = { tool: string; args: unknown };

function sessionGrantRefusedFor(registry: ToolRegistry, pend: PendingAsk, proposal: Proposal): boolean {
  return sessionGrantRefused(
    registry,
    { askScope: pend.askScope, outsideItem: pend.outsideItem !== undefined, kind: pend.kind },
    proposal,
  );
}

function repeatRefused(registry: ToolRegistry, pend: PendingAsk, proposal: Proposal): boolean {
  return sessionRepeatRefused(
    registry,
    { askScope: pend.askScope, irreversible: pend.irreversible === true, outsideItem: pend.outsideItem !== undefined },
    proposal,
  );
}

export async function respondApproval(
  deps: SessionDeps,
  params: ApprovalAnswer,
  ctx: ConnectionContext,
): Promise<{ accepted: boolean; outcome?: "already_answered" | "stale" }> {
  const session = requireSession(deps, params.sessionId);
  const provenance = buildProvenance(ctx, { via: params.via, autoApprovedBy: params.autoApprovedBy });
  if (session.answeredAsks.has(params.askId)) return refuseAnswer(deps, session, params.askId, "already_answered", provenance, ctx);
  const pend = session.turn?.phase === "waiting" ? session.turn.pendingAsk : null;
  if (!pend || params.askId !== pend.askId || params.argHash !== pend.argHash) {
    return refuseAnswer(deps, session, params.askId, "stale", provenance, ctx);
  }
  if (pend.kind !== "tool" && pend.kind !== "amendment" && pend.kind !== "verification") {
    return refuseAnswer(deps, session, params.askId, "stale", provenance, ctx);
  }
  if (params.decision === "project") {
    throttleRejection(deps, session, params.askId, provenance, ctx);
    try {
      appendEvent(deps.db, session.turn?.runId ?? session.sessionId, "approval.rejected", { askId: params.askId, outcome: "unsupported_decision", provenance }, { actor: "user" });
    } catch {}
    throw jsonRpcError(ERROR_CODES.invalid_state, "project grants need the policy file");
  }
  const turn = session.turn;
  if (!turn) return refuseAnswer(deps, session, params.askId, "stale", provenance, ctx);
  const amendProposal = pend.kind === "amendment" ? readProposalArgs(deps.db, pend.proposalEventId) : null;
  const humanOnly = isHumanOnlyAsk(pend, sessionRegistry(deps, session), {
    projectRoot: session.projectRoot,
    stateDir: deps.stateDir,
    ...(pend.effectiveEffectClass !== undefined ? { effectClass: pend.effectiveEffectClass } : {}),
    ...(amendProposal ? { args: amendProposal.args } : {}),
  });
  const runCmdAmendmentAllowed = mayAnswerRunCmdAmendment(
    {
      kind: pend.kind,
      ...(pend.tool !== undefined ? { tool: pend.tool } : {}),
      ...(pend.effectiveEffectClass !== undefined ? { effectClass: pend.effectiveEffectClass } : {}),
      ...(pend.outsideRoot !== undefined ? { outsideRoot: pend.outsideRoot } : {}),
    },
    provenance,
  );
  if (params.decision === "session" || params.decision === "session_grant") {
    const proposal = pend.kind === "verification" ? null : readProposalArgs(deps.db, pend.proposalEventId);
    const refused = params.decision === "session" ? repeatRefused : sessionGrantRefusedFor;
    if (!proposal || refused(sessionRegistry(deps, session), pend, proposal)) {
      throttleRejection(deps, session, params.askId, provenance, ctx);
      try {
        appendEvent(deps.db, turn.runId, "approval.rejected", { askId: params.askId, outcome: "unsupported_decision", provenance }, { actor: "user" });
      } catch {}
      throw jsonRpcError(ERROR_CODES.invalid_state, "this call always asks; it cannot be allowed for the session");
    }
  }
  if (params.decision === "always") {
    const def = pend.tool ? getTool(sessionRegistry(deps, session), pend.tool) : undefined;
    if (pend.kind !== "tool" || pend.outsideItem || !pend.tool || !pend.mcpDefHash || def?.mcp === undefined) {
      throttleRejection(deps, session, params.askId, provenance, ctx);
      try {
        appendEvent(deps.db, turn.runId, "approval.rejected", { askId: params.askId, outcome: "unsupported_decision", provenance }, { actor: "user" });
      } catch {}
      throw jsonRpcError(ERROR_CODES.invalid_state, "only a server tool call can be always allowed");
    }
    if (!canApproveOutsideItem(ctx.client)) {
      try {
        appendEvent(deps.db, turn.runId, "approval.rejected", { askId: params.askId, outcome: "needs_human_admin", provenance }, { actor: "user" });
      } catch {}
      throw jsonRpcError(
        ERROR_CODES.forbidden_scope,
        "only a person's client with the admin scope and no folder limit can always allow a server tool",
      );
    }
    const liveState = session.mcp?.toolState(pend.tool)?.state;
    if (liveState && liveState.defHash !== pend.mcpDefHash) {
      try {
        appendEvent(deps.db, turn.runId, "approval.rejected", { askId: params.askId, outcome: "stale", provenance }, { actor: "user" });
      } catch {}
      throw jsonRpcError(ERROR_CODES.invalid_state, "this tool changed since the card was shown; look at it again");
    }
    try {
      openAllowedTools(deps.stateDir).allow({
        tool: pend.tool,
        defHash: pend.mcpDefHash,
        by: {
          ...ctx.client!,
          scopes: [...ctx.client!.scopes],
          projects: [...ctx.client!.projects],
        },
      });
    } catch (e) {
      if (e instanceof NotAPersonError) throw jsonRpcError(ERROR_CODES.forbidden_scope, e.message);
      throw jsonRpcError(ERROR_CODES.invalid_state, e instanceof Error ? e.message : String(e));
    }
  }
  if (params.decision !== "deny" && pend.outsideItem) {
    if (!canApproveOutsideItem(ctx.client) || !provenance.human) {
      try {
        appendEvent(deps.db, turn.runId, "approval.rejected", { askId: params.askId, outcome: "needs_human_admin", provenance }, { actor: "user" });
      } catch {}
      throw jsonRpcError(
        ERROR_CODES.forbidden_scope,
        "only a person's client with the admin scope and no folder limit can approve an outside item",
      );
    }
    const items = deps.outsideItems
      ? deps.outsideItems(session.projectRoot)
      : [
          ...skillOutsideItemsForProject(deps.stateDir, session.projectRoot),
          ...guideOutsideItemsForState(deps.stateDir),
          ...mcpOutsideItemsForState(deps.stateDir, session.projectRoot),
          ...hookOutsideItemsForProject(deps.stateDir, session.projectRoot),
          ...lspOutsideItemsForProject(deps.stateDir, session.projectRoot),
        ];
    const approved = approveOutsideItemFromClient({
      stateDir: deps.stateDir,
      projectRoot: session.projectRoot,
      items,
      ref: pend.outsideItem,
      client: ctx.client,
    });
    if (!approved.ok) {
      try {
        appendEvent(deps.db, turn.runId, "approval.rejected", { askId: params.askId, outcome: approved.code, provenance }, { actor: "user" });
      } catch {}
      throw jsonRpcError(
        approved.code === "needs_human" ? ERROR_CODES.forbidden_scope : ERROR_CODES.invalid_state,
        approved.reason,
      );
    }
    if (pend.outsideItem.kind === "mcp-server") {
      session.mcp?.rereadServerApproval(pend.outsideItem.name);
    }
  } else if (params.decision !== "deny" && humanOnly && !provenance.human && !runCmdAmendmentAllowed) {
    try {
      appendEvent(deps.db, turn.runId, "approval.rejected", { askId: params.askId, outcome: "needs_human", provenance }, { actor: "user" });
    } catch {}
    refuseNonHuman(params, provenance);
  }
  if (params.decision !== "deny") ensureTurnExecBase(deps, session, turn);
  if (params.decision === "session" || params.decision === "session_grant") {
    if (params.decision === "session_grant" && pend.kind === "amendment") session.envelopeRun = turn.runId;
    if (params.decision === "session") {
      session.sessionAllows.set(pend.argHash, {
        askId: params.askId,
        clientId: provenance.clientId,
        kind: provenance.kind,
        channel: provenance.channel,
        human: provenance.human,
        ...(provenance.program !== undefined ? { program: provenance.program, actsAsUser: true } : {}),
        ...(pend.mcpDefHash !== undefined ? { mcpDefHash: pend.mcpDefHash } : {}),
      });
    }
  }
  logAnswer(deps, turn.runId, params.askId, params.decision, provenance);
  session.answeredAsks.add(params.askId);
  if (params.decision === "deny" && pend.kind === "verification") {
    resumeWaitingTurn(deps, session, params.askId, { rejectUnverified: true as const });
    return { accepted: true };
  }
  resumeWaitingTurn(deps, session, params.askId, {
    ...(params.decision === "deny"
      ? {
          denyAsk: true as const,
          ...(params.reason ? { denyReason: params.reason } : {}),
          denyHuman: provenance.human,
          ...(provenance.program !== undefined ? { program: provenance.program } : {}),
        }
      : {
          humanApprovalId: answererId(ctx, params.askId),
          ...(pend.kind === "amendment" ? { approveAmendment: true as const } : {}),
          ...(provenance.program !== undefined ? { program: provenance.program } : {}),
          ...(pend.outsideItem && ctx.client ? { outsideApprover: ctx.client } : {}),
        }),
    ...(params.decision === "run" && !pend.outsideItem ? { grantScope: "run" as const } : {}),
    ...(params.decision === "session_grant" ? { grantScope: "run" as const, onRunGrant: (g: GrantRecord) => {
          session.sessionGrants.push(g);
          session.grantAsks.set(g, params.askId);
        } } : {}),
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
  if (session.answeredAsks.has(params.askId)) return refuseAnswer(deps, session, params.askId, "already_answered", provenance, ctx);
  const pend = session.turn?.phase === "waiting" ? session.turn.pendingAsk : null;
  if (!pend || params.askId !== pend.askId || pend.kind !== "ask_user") {
    return refuseAnswer(deps, session, params.askId, "stale", provenance, ctx);
  }
  const turn = session.turn;
  if (!turn) return refuseAnswer(deps, session, params.askId, "stale", provenance, ctx);
  ensureTurnExecBase(deps, session, turn);
  logAnswer(deps, turn.runId, params.askId, "answered", provenance);
  session.answeredAsks.add(params.askId);
  resumeWaitingTurn(deps, session, params.askId, {
    answer: params.answer,
    answerOrigin: provenance.human ? "human" : "agent",
    ...(provenance.program !== undefined ? { program: provenance.program } : {}),
  });
  return { accepted: true };
}

export function applySessionAllow(deps: SessionDeps, session: SessionRecord): boolean {
  const turn = session.turn;
  const pend = turn?.phase === "waiting" ? turn.pendingAsk : null;
  if (!turn || !pend || (pend.kind !== "tool" && pend.kind !== "amendment")) return false;
  const allow = session.sessionAllows.get(pend.argHash);
  const proposal = readProposalArgs(deps.db, pend.proposalEventId);
  if (!allow || (isHumanOnlyAsk(pend, sessionRegistry(deps, session), {
    projectRoot: session.projectRoot,
    stateDir: deps.stateDir,
    ...(pend.effectiveEffectClass !== undefined ? { effectClass: pend.effectiveEffectClass } : {}),
    ...(proposal ? { args: proposal.args } : {}),
  }) && !allow.human)) return false;
  if ((allow.mcpDefHash !== undefined || pend.mcpDefHash !== undefined) && allow.mcpDefHash !== pend.mcpDefHash) return false;
  if (!proposal || repeatRefused(sessionRegistry(deps, session), pend, proposal)) return false;
  ensureTurnExecBase(deps, session, turn);
  const provenance: AnswerProvenance = {
    clientId: allow.clientId,
    kind: allow.kind,
    channel: allow.channel,
    human: allow.human,
    ...(allow.program !== undefined ? { program: allow.program } : {}),
    via: "session-allow",
  };
  appendEvent(deps.db, turn.runId, "approval.answered", { askId: pend.askId, decision: "session", provenance, sessionAllowFrom: allow.askId }, { actor: "user" });
  session.answeredAsks.add(pend.askId);
  resumeWaitingTurn(deps, session, pend.askId, {
    humanApprovalId: `session:${session.sessionId}:${pend.askId}`,
    ...(provenance.program !== undefined ? { program: provenance.program } : {}),
    ...(pend.kind === "amendment" ? { approveAmendment: true as const } : {}),
  });
  return true;
}
