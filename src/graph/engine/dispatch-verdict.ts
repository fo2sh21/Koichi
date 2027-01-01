import { appendEvent } from "../../core/event-log.ts";
import { discardStagingPayload } from "../../core/state-dir.ts";
import type { Verdict } from "../../gateway/gateway.ts";
import type { ModelToolProposal } from "../nodes.ts";
import type { ToolDispatchResult } from "../runtime.ts";
import type { formatProposalArgsForLog } from "../../tools/write_file.ts";
import { appendUserDenial } from "./ask-user.ts";
import { holdCall } from "./dispatch-hold.ts";
import { warnBeforeFailureStop } from "./failure-warning.ts";
import { secondChance } from "./second-chance.ts";
import { handleBreakerTrigger } from "./guards.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import { appendToolResult, noteAppended } from "./provider-turn.ts";
import { failRunWithReason, failSingleToolDirect, saveCursorAndPause } from "./outcomes.ts";
import { pushObservation } from "./observations.ts";
import type { RunContext } from "./run-context.ts";
import type { CursorFrame, GraphRunOutcome, PendingProposalState } from "./types.ts";

export function handleGateVerdict(input: {
  rc: RunContext;
  verdict: Verdict;
  nodeId: string;
  toolName: string;
  proposalEventId: number | undefined;
  isDeferred: boolean;
  deferredProposalId: number | undefined;
  nextNodeAfterPending: string | null;
  retryCursorNodeId: string | null | undefined;
  frames: CursorFrame[];
  breakerFrames: CursorFrame[];
  remainingProposals: ModelToolProposal[] | undefined;
  stageDeferredIfNeeded: () => void;
  buildPendingState: () => PendingProposalState;
  toolCallId?: string;
  frozenArgs: unknown;
  formatted: ReturnType<typeof formatProposalArgsForLog>;
  resumed: boolean;
  mcpDefHash?: string;
}): { result: ToolDispatchResult; earlyReturn?: GraphRunOutcome } | null {
  const { rc, verdict, nodeId, toolName, proposalEventId, isDeferred, deferredProposalId, nextNodeAfterPending, retryCursorNodeId, frames, breakerFrames, remainingProposals, stageDeferredIfNeeded, buildPendingState, toolCallId } = input;
  const { db, opts, runId, desugared, observations, maxFailuresCap } = rc;
  const scriptCaller = rc.currentCaller?.kind === "script" ? { caller: rc.currentCaller } : {};
  const byScript = "caller" in scriptCaller;
  if (verdict.verdict === "ask") {
    if (desugared.tier === "auto") {
      if (isDeferred && opts.stateDir && deferredProposalId !== undefined) {
        discardStagingPayload(opts.stateDir, deferredProposalId);
      }
      const autoReason =
        toolName === "run_cmd" && verdict.effectiveEffectClass === "persistent_effect"
          ? "detached_blocked"
          : verdict.effectiveEffectClass === "self_config" || verdict.effectiveEffectClass === "persistent_effect"
            ? "self_config_blocked"
            : verdict.amendmentRequired
              ? "amendment_rejected"
              : "out_of_allowlist";
      withLogWriteRetry("tool.denied.ask_auto", () =>
        appendEvent(
          db,
          runId,
          "tool.denied",
          {
            nodeId,
            tool: toolName,
            reason: verdict.reason,
            autoReason,
            ...(verdict.permission ? { permission: verdict.permission } : {}),
            ...(rc.program !== undefined ? { program: rc.program } : {}),
            ...scriptCaller,
          },
          { parentId: proposalEventId, actor: "kernel" },
        ),
      );
      const early = failRunWithReason(rc, autoReason, verdict.reason, proposalEventId);
      return {
        result: { ok: false, denied: true, error: verdict.reason, earlyOutcome: early },
        earlyReturn: early,
      };
    }

    stageDeferredIfNeeded();
    const held = holdCall({ ...input, toolCallId });
    if (held) return held;

    const pauseReason = verdict.amendmentRequired ? "awaiting-amendment" : "awaiting-ask";
    const early = saveCursorAndPause(
      rc,
      pauseReason,
      {
        nodeId,
        tool: toolName,
        askScope: verdict.askScope,
        reason: verdict.reason,
        ...(typeof verdict.inProjectRoot === "boolean" ? { inProjectRoot: verdict.inProjectRoot } : {}),
        ...(verdict.classification?.outsideWrite === true ? { outsideWrite: true } : {}),
        ...(verdict.effectiveEffectClass ? { effectiveEffectClass: verdict.effectiveEffectClass } : {}),
        ...(verdict.reversibility === "irreversible" ? { irreversible: true } : {}),
        ...(verdict.permission ? { permission: verdict.permission } : {}),
        ...(verdict.reviewReason ? { reviewReason: verdict.reviewReason } : {}),
        ...(verdict.outsideItem ? { outsideItem: verdict.outsideItem } : {}),
        ...(verdict.outsideItemCard ? { card: verdict.outsideItemCard } : {}),
        ...(input.mcpDefHash !== undefined ? { mcpDefHash: input.mcpDefHash } : {}),
      },
      nextNodeAfterPending,
      frames,
      buildPendingState(),
      proposalEventId,
    );
    return {
      result: { ok: false, paused: true, pauseReason, earlyOutcome: early },
      earlyReturn: early,
    };
  }

  if (verdict.verdict === "deny") {
    if (isDeferred && opts.stateDir && deferredProposalId !== undefined) {
      discardStagingPayload(opts.stateDir, deferredProposalId);
    }
    const deniedEv = withLogWriteRetry("tool.denied", () =>
      appendEvent(
        db,
        runId,
        "tool.denied",
        {
          nodeId,
          tool: toolName,
          reason: verdict.reason,
          ...(verdict.permission ? { permission: verdict.permission } : {}),
          ...(verdict.refusedBy ? { refusedBy: verdict.refusedBy } : {}),
          ...(rc.program !== undefined ? { program: rc.program } : {}),
          ...scriptCaller,
        },
        { parentId: proposalEventId, actor: "kernel" },
      ),
    );
    if (toolCallId) {
      const note = rc.singleUseDenyNote;
      rc.singleUseDenyNote = undefined;
      if (note !== undefined) {
        withLogWriteRetry("tool.denied.result", () => appendUserDenial(rc, toolCallId, note));
      } else {
        const items = withLogWriteRetry("tool.denied.result", () => appendToolResult(rc, toolCallId, false, `denied: ${verdict.reason}`, "harness"));
        noteAppended(rc, items);
      }
    }
    pushObservation(observations, { tool: toolName, ok: false, denied: true, error: verdict.reason });
    if (verdict.refusedBy === "reviewer") {
      return { result: { ok: false, denied: true, error: verdict.reason, eventId: deniedEv.id } };
    }
    rc.consecutiveFailures++;
    const directFail = byScript ? null : failSingleToolDirect(rc, nodeId, verdict.reason, deniedEv.id);
    if (directFail) {
      return {
        result: { ok: false, denied: true, error: verdict.reason, eventId: deniedEv.id, earlyOutcome: directFail },
        earlyReturn: directFail,
      };
    }
    if (!byScript) warnBeforeFailureStop(rc);
    if (!byScript && rc.consecutiveFailures >= maxFailuresCap && !secondChance(rc, "repeated_failures", `${rc.consecutiveFailures} failed calls in a row`)) {
      const retryCursor = retryCursorNodeId !== undefined ? retryCursorNodeId : nextNodeAfterPending;
      const early = handleBreakerTrigger(
        rc,
        "repeated_failures",
        `${rc.consecutiveFailures} consecutive failures`,
        { nodeId, tool: toolName, failures: rc.consecutiveFailures },
        retryCursor,
        breakerFrames,
        deniedEv.id,
        remainingProposals,
      );
      return {
        result: { ok: false, denied: true, error: verdict.reason, eventId: deniedEv.id, earlyOutcome: early },
        earlyReturn: early,
      };
    }
    return {
      result: { ok: false, denied: true, error: verdict.reason, eventId: deniedEv.id },
    };
  }
  return null;
}
