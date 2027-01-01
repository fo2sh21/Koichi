import { appendEvent } from "../../core/event-log.ts";
import type { HoldAsk } from "../../graph/engine/dispatch-hold.ts";
import { approveOutsideItemFromClient, canApproveOutsideItem, parseOutsideItemRef } from "../../graph/engine/outside-open-ask.ts";
import { skillOutsideItemsForProject } from "../../runtime/skills-home.ts";
import { guideOutsideItemsForState } from "../../runtime/guides-home.ts";
import { mcpOutsideItemsForState } from "../../runtime/mcp-home.ts";
import { hookOutsideItemsForProject } from "../../runtime/hooks-home.ts";
import { lspOutsideItemsForProject } from "../../runtime/lsp-home.ts";
import type { HeldAction, HeldOutcome, HeldRespondParams, HeldRespondResult } from "../../protocol/held.ts";
import type { ConnectionContext } from "../connection.ts";
import { formatApprovalCard, cleanCardLine } from "../card-title.ts";
import { askTitle } from "../ask-title.ts";
import { clip, scrubText, toolTitle } from "../project-items.ts";
import { detailBudget, heldDetail } from "./held-detail.ts";
import { throttleRejection } from "./approvals.ts";
import { readHeld, stillOpen, wireHeldId, type HeldCall } from "./held-log.ts";
import { drainHeld, exactArgs } from "./held-run.ts";
import { buildProvenance, mayAnswerRunCmdAmendment, reachesOutsideRoot } from "./provenance.ts";
import type { SessionRecord } from "./store.ts";
import { assertNotBusy, isSmartMode, readProposalArgs, requireSession, type SessionDeps } from "./turns.ts";

/** Smart mode parks asks for the end, except a call the person already allowed for the session: that one runs at once. */
export function smartOpts(session: SessionRecord): { smart?: true; holdAsks?: (ask: HoldAsk) => boolean } {
  if (!isSmartMode(session)) return {};
  return {
    smart: true,
    holdAsks: (ask) => {
      const allow = session.sessionAllows.get(ask.argHash);
      if (!allow) return true;
      // A session allow tied to an MCP definition hash must never skip holding on argHash alone.
      return allow.mcpDefHash !== undefined;
    },
  };
}

const CUT_ARGUMENTS = /(?:…\(cut\)|\.\.\. \(\d+ characters cut\))$/;

function argumentsWereShortened(card: string): boolean {
  return card.split("\n").some((line) => line.startsWith("Arguments: ") && CUT_ARGUMENTS.test(line));
}

function toWire(deps: SessionDeps, call: HeldCall, running: boolean): HeldAction {
  const proposal = readProposalArgs(deps.db, call.proposalId);
  const scope = typeof call.payload["askScope"] === "string" ? call.payload["askScope"] : undefined;
  const outsideRef = parseOutsideItemRef(call.payload["outsideItem"]);
  const mcpDefHash =
    typeof call.payload["mcpDefHash"] === "string" && call.payload["mcpDefHash"].length > 0 ? call.payload["mcpDefHash"] : null;
  const rawCard = Array.isArray(call.payload["card"]) ? (call.payload["card"] as unknown[]) : [];
  const isHook = outsideRef?.kind === "hook";
  const isLsp = outsideRef?.kind === "language-server";
  const isQuestion = isHook || isLsp;
  const card =
    rawCard.some((line) => typeof line === "string") && (isQuestion || outsideRef?.kind === "mcp-server" || mcpDefHash !== null)
      ? formatApprovalCard(rawCard, { hash: isQuestion || outsideRef?.kind === "mcp-server" ? null : mcpDefHash })
      : undefined;
  const argsDetail = isQuestion ? "" : proposal ? heldDetail(exactArgs(deps, call) ?? proposal.args) : "";
  const detail =
    isQuestion
      ? (card ?? "")
      : card !== undefined
        ? argumentsWereShortened(card) && argsDetail.length > 0
          ? `${card}\nFull arguments:\n${cleanCardLine(argsDetail)}`
          : card
        : argsDetail;
  return {
    heldId: wireHeldId(call.id),
    turnId: call.runId,
    itemId: String(call.proposalId),
    tool: isHook ? "hook" : isLsp ? "language-server" : clip(call.tool, 256),
    title: isHook
      ? clip(`Hook ${outsideRef.name} needs approval`, 4096)
      : isLsp
        ? clip(`Language server ${outsideRef.name} needs approval`, 4096)
        : clip(askTitle(call.tool, proposal ? toolTitle(call.tool, proposal.args) : "", scope), 4096),
    argHash: call.argHash,
    reason: clip(scrubText(call.reason), 4096),
    humanOnly: call.humanOnly,
    ...(call.irreversible ? { irreversible: true } : {}),
    ...(call.recheck ? { recheck: true } : {}),
    // The log has only a hash for a large write; the exact call has its text.
    detail,
    state: running ? "running" : call.answer ? "approved" : "waiting",
  };
}

export function listHeld(deps: SessionDeps, params: { sessionId: string }): { sessionId: string; held: HeldAction[] } {
  const now = requireSession(deps, params.sessionId).turn?.runId;
  const running = (c: HeldCall): boolean => now !== undefined && c.startedIn === now;
  const held = readHeld(deps.db, params.sessionId).filter((c) => stillOpen(c) || running(c));
  const fit = detailBudget();
  return {
    sessionId: params.sessionId,
    held: held.map((c) => {
      const wire = toWire(deps, c, running(c));
      return { ...wire, detail: fit(wire.detail) };
    }),
  };
}

export function respondHeld(deps: SessionDeps, params: HeldRespondParams, ctx: ConnectionContext): HeldRespondResult {
  const session = requireSession(deps, params.sessionId);
  assertNotBusy(session);
  const provenance = buildProvenance(ctx, { via: params.via, autoApprovedBy: params.autoApprovedBy });
  const calls = new Map(readHeld(deps.db, session.sessionId).map((c) => [wireHeldId(c.id), c]));
  const answered = new Set<string>();
  const results = params.answers.map((answer): { heldId: string; outcome: HeldOutcome } => {
    const { heldId, decision, reason } = answer;
    const call = calls.get(heldId);
    const outsideRef = call ? parseOutsideItemRef(call.payload["outsideItem"]) : undefined;
    const heldEffectClass = typeof call?.payload["effectClass"] === "string" ? (call.payload["effectClass"] as string) : undefined;
    const runCmdAmendmentAllowed =
      call !== undefined &&
      call.payload["irreversible"] !== true &&
      mayAnswerRunCmdAmendment(
        { kind: call.askKind, tool: call.tool, outsideRoot: reachesOutsideRoot(call.payload), ...(heldEffectClass !== undefined ? { effectClass: heldEffectClass } : {}) },
        provenance,
      );
    let outcome: HeldOutcome =
      !call || call.argHash !== answer.argHash ? "stale"
      : call.answer || answered.has(heldId) ? "already_answered"
      : call.superseded ? "stale"
      : decision === "yes" && outsideRef && !canApproveOutsideItem(ctx.client) ? "needs_human"
      : decision === "yes" && call.humanOnly && !provenance.human && !runCmdAmendmentAllowed ? "needs_human"
      : "accepted";
    if (outcome === "accepted" && call && decision === "yes" && outsideRef) {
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
        ref: outsideRef,
        client: ctx.client,
      });
      if (!approved.ok) outcome = approved.code;
      if (approved.ok && outsideRef.kind === "mcp-server") {
        session.mcp?.rereadServerApproval(outsideRef.name);
      }
    }
    if (outcome === "accepted" && call) {
      appendEvent(deps.db, session.sessionId, "held.answered", { heldId: call.id, decision, ...(reason ? { reason } : {}), provenance }, { actor: "user" });
      answered.add(heldId);
    }
    return { heldId, outcome };
  });
  for (const r of results) {
    if (r.outcome === "accepted") continue;
    try {
      throttleRejection(deps, session, r.heldId, provenance, ctx);
    } catch (e) {
      // The answers that were taken must still be reported.
      if (answered.size === 0) throw e;
      break;
    }
    appendEvent(deps.db, session.sessionId, "approval.rejected", { askId: r.heldId, outcome: r.outcome, provenance }, { actor: "user" });
  }
  if (results.some((r) => r.outcome === "accepted")) drainHeld(deps, session);
  return { results };
}
