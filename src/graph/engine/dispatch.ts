import { appendEvent, appendEventGuarded, GuardRejected, withEventTransaction, type LogEvent } from "../../core/event-log.ts";
import type { TranscriptItem } from "../../core/transcript.ts";
import { acquireWorkspaceLease, checkWritePathFence, recordFenceLost, WorkspaceLeaseConflictError } from "../../core/lease.ts";
import { defaultStateDir, discardStagingPayload, promoteStagingToBlob, sha256Hex, writeManifest, writeStagingPayload } from "../../core/state-dir.ts";
import { deepFreeze } from "../../core/freeze.ts";
import { check, type ConstraintSpec } from "../../gateway/gateway.ts";
import { hashCanonicalPath, type Reversibility } from "../../tools/contracts.ts";
import { defaultRegistry } from "../../tools/registry.ts";
import { argsForDeferredResumeCheck, formatProposalArgsForLog } from "../../tools/write_file.ts";
import type { ModelToolProposal } from "../nodes.ts";
import type { ToolDispatchResult } from "../runtime.ts";
import { handleBreakerTrigger, markDistinctProgress, runWithInactivityTimeout } from "./guards.ts";
import { maybePauseForAskUser, maybeRecordAskUserAnswer } from "./ask-user.ts";
import { appendToolResult, noteAppended } from "./provider-turn.ts";
import { canonicalJson, safeReadRun, stripEphemeralFields, WatchdogTimeoutError, withLogWriteRetry } from "./log-retry.ts";
import { failRunWithReason, failSingleToolDirect, releaseActiveLeaseSafe, saveCursorAndPause } from "./outcomes.ts";
import { pushObservation } from "./observations.ts";
import type { RunContext } from "./run-context.ts";
import type { CursorFrame, GraphRunOutcome, PendingProposalState } from "./types.ts";

export function declaredConstraints(rc: RunContext): ConstraintSpec[] {
  return [...rc.desugared.constraints, ...rc.activeSubgraphs.flatMap((f) => f.manifest.constraints ?? [])];
}

export async function dispatchSingleTool(
  rc: RunContext,
  nodeId: string,
  toolName: string,
  rawArgs: unknown,
  existingProposalEventId?: number,
  remainingProposals?: ModelToolProposal[],
  frames: CursorFrame[] = [],
  nextCursorNodeId?: string | null,
  stopReasonAfterPending?: "completed" | "abstain" | "continue",
  retryCursorNodeId?: string | null,
  nodeReversibility?: Reversibility,
  deferredResumeMeta?: { proposalEventId: number; contentSha256: string; canonicalAbs?: string },
  retryFrames?: CursorFrame[],
  toolCallId?: string,
): Promise<{
  result: ToolDispatchResult;
  earlyReturn?: GraphRunOutcome;
}> {
  const { db, opts, runId, desugared, stateMap, observations, trackedPaths, callHistory, repeatedWarnCap, repeatedPauseCap, maxFailuresCap } = rc;
  const askAnswer = maybeRecordAskUserAnswer(rc, toolName, existingProposalEventId, toolCallId);
  if (askAnswer) return askAnswer;
  const frozenArgs = deepFreeze(structuredClone(rawArgs));
  const formatted = formatProposalArgsForLog(toolName, frozenArgs);
  const isDeferred = Boolean(deferredResumeMeta) || formatted.deferred;
  const deferredSha256 = deferredResumeMeta?.contentSha256 ?? formatted.contentSha256;
  let proposalEventId = existingProposalEventId;

  if (proposalEventId === undefined) {
    const propEv = withLogWriteRetry("tool.proposed", () =>
      appendEvent(
        db,
        runId,
        "tool.proposed",
        {
          nodeId,
          tool: toolName,
          args: formatted.logArgs,
          ...(formatted.deferred
            ? { deferred: true, contentSha256: formatted.contentSha256, bytes: formatted.bytes }
            : {}),
        },
        { actor: "model" },
      ),
    );
    proposalEventId = propEv.id;
  }
  const deferredProposalId = deferredResumeMeta?.proposalEventId ?? proposalEventId;
  const askPause = maybePauseForAskUser(rc, {
    nodeId,
    toolName,
    args: frozenArgs,
    proposalEventId,
    remainingProposals,
    frames,
    nextCursorNodeId,
    stopReasonAfterPending,
    nodeReversibility,
    toolCallId,
  });
  if (askPause) return askPause;
  const breakerFrames = retryCursorNodeId !== undefined && retryFrames ? retryFrames : frames;

  const approvalToUse = rc.singleUseApprovalId;
  rc.singleUseApprovalId = undefined;
  const amendToUse = rc.singleUseAmendmentApproved;
  rc.singleUseAmendmentApproved = false;

  const verdict = check(toolName, deferredResumeMeta ? argsForDeferredResumeCheck(frozenArgs) : frozenArgs, {
    registry: opts.registry,
    mode: opts.mode,
    projectRoot: opts.projectRoot,
    outsideRootPolicy: opts.outsideRootPolicy,
    db,
    runId,
    planEnvelope: rc.currentEnvelope,
    // Constraints declared by the sub-graphs now running apply on top of the graph's own; same-id
    // entries are all checked, so the tighter version wins.
    constraints: declaredConstraints(rc),
    humanApprovalId: approvalToUse,
    amendmentApproved: amendToUse,
    nodeReversibility,
    stateDir: opts.stateDir,
    harnessRoot: opts.harnessRoot,
    approvalsAllow: opts.approvalsAllow,
  });

  const stageDeferredIfNeeded = (): void => {
    if (!deferredResumeMeta && formatted.deferred) {
      const stateDir = opts.stateDir ?? defaultStateDir();
      const rec = frozenArgs as {
        path: string;
        content: string;
        mode?: "overwrite" | "create_only";
        expectedSha256?: string;
        expectedMtimeMs?: number;
      };
      writeStagingPayload(
        stateDir,
        {
          proposalId: proposalEventId!,
          path: rec.path,
          mode: rec.mode ?? "overwrite",
          contentSha256: formatted.contentSha256!,
          content: rec.content,
          expectedSha256: rec.expectedSha256,
          expectedMtimeMs: rec.expectedMtimeMs,
        },
        {
          canonicalAbs: verdict.abs,
          harnessRootReal: opts.harnessRoot,
        },
      );
    }
  };

  const nextNodeAfterPending =
    nextCursorNodeId !== undefined
      ? nextCursorNodeId
      : (desugared.edgesByFrom.get(nodeId)?.[0]?.to ?? null);

  const buildPendingState = (): PendingProposalState => ({
    proposalEventId: proposalEventId!,
    nodeId,
    tool: toolName,
    args: formatted.deferred ? formatted.logArgs : frozenArgs,
    deferred: isDeferred,
    contentSha256: deferredSha256,
    askScope: verdict.askScope,
    amendmentRequired: verdict.amendmentRequired,
    effectiveEffectClass: verdict.effectiveEffectClass,
    inProjectRoot: verdict.inProjectRoot,
    stopReasonAfterPending,
    remainingProposals,
    canonicalAbs: deferredResumeMeta?.canonicalAbs ?? verdict.abs,
    nodeReversibility,
    ...(toolCallId ? { toolCallId } : {}),
  });

  if (verdict.verdict === "ask") {
    if (desugared.tier === "auto") {
      if (isDeferred && opts.stateDir && deferredProposalId !== undefined) {
        discardStagingPayload(opts.stateDir, deferredProposalId);
      }
      const autoReason =
        verdict.effectiveEffectClass === "self_config" || verdict.effectiveEffectClass === "persistent_effect"
          ? "self_config_blocked"
          : verdict.amendmentRequired
            ? "amendment_rejected"
            : "out_of_allowlist";
      withLogWriteRetry("tool.denied.ask_auto", () =>
        appendEvent(
          db,
          runId,
          "tool.denied",
          { nodeId, tool: toolName, reason: verdict.reason, autoReason },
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

    const pauseReason = verdict.amendmentRequired ? "awaiting-amendment" : "awaiting-ask";
    const early = saveCursorAndPause(
      rc,
      pauseReason,
      {
        nodeId,
        tool: toolName,
        askScope: verdict.askScope,
        reason: verdict.reason,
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
        { nodeId, tool: toolName, reason: verdict.reason },
        { parentId: proposalEventId, actor: "kernel" },
      ),
    );
    rc.consecutiveFailures++;
    pushObservation(observations, { tool: toolName, ok: false, denied: true, error: verdict.reason });
    const directFail = failSingleToolDirect(rc, nodeId, verdict.reason, deniedEv.id);
    if (directFail) {
      return {
        result: { ok: false, denied: true, error: verdict.reason, eventId: deniedEv.id, earlyOutcome: directFail },
        earlyReturn: directFail,
      };
    }
    if (rc.consecutiveFailures >= maxFailuresCap) {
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

  const def = (opts.registry ?? defaultRegistry()).tools.get(toolName)!;
  const effectiveReversibility: Reversibility =
    verdict.reversibility === "irreversible" || nodeReversibility === "irreversible"
      ? "irreversible"
      : nodeReversibility === "compensable"
        ? "compensable"
        : (verdict.reversibility ?? def.reversibility ?? "reversible");
  if (def.tier !== "read" && opts.stateDir) {
    const needsAcquire = !rc.activeLease;
    const needsExpand =
      Boolean(rc.activeLease && verdict.matchedRootReal) &&
      !rc.activeLease!.locks.some((l) => l.rootReal === verdict.matchedRootReal);
    if (needsAcquire || needsExpand) {
      const existingRoots = rc.activeLease ? rc.activeLease.locks.map((l) => l.rootReal) : [];
      const allRoots = needsExpand
        ? [...existingRoots, verdict.matchedRootReal!]
        : [opts.projectRoot, ...(opts.outsideRootPolicy?.allowedRoots ?? [])];
      if (needsExpand) {
        releaseActiveLeaseSafe(rc);
      }
      try {
        rc.activeLease = acquireWorkspaceLease(db, runId, allRoots, { stateDir: opts.stateDir });
      } catch (err) {
        if (err instanceof WorkspaceLeaseConflictError) {
          if (desugared.tier === "auto") {
            if (isDeferred && opts.stateDir && deferredProposalId !== undefined) {
              discardStagingPayload(opts.stateDir, deferredProposalId);
            }
            const early = failRunWithReason(rc, "execution_error", err.message, proposalEventId, "lease_conflict");
            return {
              result: { ok: false, error: err.message, earlyOutcome: early },
              earlyReturn: early,
            };
          }
          stageDeferredIfNeeded();
          const early = saveCursorAndPause(
            rc,
            "awaiting-lease",
            {
              reason: err.message,
              holdingRunId: err.holdingRunId,
              holdingPid: err.holdingPid,
              root: err.rootReal,
            },
            nextNodeAfterPending,
            frames,
            buildPendingState(),
            proposalEventId,
          );
          return {
            result: { ok: false, paused: true, pauseReason: "awaiting-lease", earlyOutcome: early },
            earlyReturn: early,
          };
        }
        throw err;
      }
    }
  }

  // Promote deferred >64 KiB payloads from staging ONLY after Gateway.check allows AND workspace lease succeeds.
  let effectiveArgs = frozenArgs;
  if (isDeferred && opts.stateDir && deferredProposalId !== undefined && deferredSha256) {
    const rec = frozenArgs as { content?: string; path: string };
    if (rec.content === "[deferred-over-64k]") {
      const promoted = promoteStagingToBlob(opts.stateDir, deferredProposalId, deferredSha256, {
        canonicalAbs: deferredResumeMeta?.canonicalAbs ?? verdict.abs,
        harnessRootReal: opts.harnessRoot,
      });
      effectiveArgs = deepFreeze({
        path: promoted.path,
        content: promoted.content,
        mode: promoted.mode,
        ...(promoted.expectedSha256 !== undefined ? { expectedSha256: promoted.expectedSha256 } : {}),
        ...(promoted.expectedMtimeMs !== undefined ? { expectedMtimeMs: promoted.expectedMtimeMs } : {}),
      });
    }
  }

  const approvedEv = withLogWriteRetry("tool.approved", () =>
    appendEvent(
      db,
      runId,
      "tool.approved",
      {
        nodeId,
        proposalId: proposalEventId,
        tool: toolName,
        tier: def.tier,
        effectClass: verdict.effectiveEffectClass ?? def.effectClass ?? "read",
        ...(def.effectClass && verdict.effectiveEffectClass && verdict.effectiveEffectClass !== def.effectClass
          ? { promotedFromEffectClass: def.effectClass }
          : {}),
        reversibility: effectiveReversibility,
        args: formatted.logArgs,
        absHash: verdict.abs ? hashCanonicalPath(verdict.abs) : null,
        humanApprovalId: approvalToUse ?? null,
        ...(verdict.autoApprovedBy ? { autoApprovedBy: verdict.autoApprovedBy } : {}),
      },
      { parentId: proposalEventId, actor: "kernel" },
    ),
  );

  if (verdict.abs) {
    trackedPaths.add(verdict.abs);
  }

  let output: unknown;
  try {
    output = await runWithInactivityTimeout(rc, `tool(${toolName})`, () =>
      Promise.resolve(
        def.run(effectiveArgs, {
          projectRoot: opts.projectRoot,
          abs: verdict.abs,
          allowedRoots: opts.outsideRootPolicy?.allowedRoots,
          stateDir: opts.stateDir,
          harnessRoot: opts.harnessRoot,
        }),
      ),
    );
  } catch (e) {
    if (e instanceof WatchdogTimeoutError) {
      if (def.tier !== "read") {
        try {
          withLogWriteRetry("unconfirmed_effect.watchdog", () =>
            appendEvent(
              db,
              runId,
              "unconfirmed_effect",
              {
                approvedEventId: approvedEv.id,
                proposalId: proposalEventId,
                tool: toolName,
                reason: "inactivity_watchdog_timeout",
              },
              { parentId: approvedEv.id, actor: "kernel" },
            ),
          );
        } catch {}
      }
      const retryCursor = retryCursorNodeId !== undefined ? retryCursorNodeId : nextNodeAfterPending;
      const early = handleBreakerTrigger(
        rc,
        "no_progress",
        e.message,
        { nodeId, tool: toolName, reason: e.message },
        retryCursor,
        breakerFrames,
        approvedEv.id,
        remainingProposals,
      );
      return {
        result: { ok: false, error: e.message, earlyOutcome: early },
        earlyReturn: early,
      };
    }
    const errMsg = e instanceof Error ? e.message : String(e);
    let errItems: TranscriptItem[] = [];
    const errEv = withLogWriteRetry("tool.result.error", () =>
      withEventTransaction(db, () => {
        const ev = appendEvent(
          db,
          runId,
          "tool.result",
          {
            nodeId,
            proposalId: proposalEventId,
            approvedEventId: approvedEv.id,
            tool: toolName,
            ok: false,
            error: errMsg,
          },
          { parentId: approvedEv.id, actor: "tool" },
        );
        errItems = toolCallId ? appendToolResult(rc, toolCallId, false, errMsg) : [];
        return ev;
      }),
    );
    noteAppended(rc, errItems);
    rc.consecutiveFailures++;
    pushObservation(observations, { tool: toolName, ok: false, error: errMsg });
    const directFail = failSingleToolDirect(rc, nodeId, errMsg, errEv.id);
    if (directFail) {
      return {
        result: { ok: false, error: errMsg, eventId: errEv.id, earlyOutcome: directFail },
        earlyReturn: directFail,
      };
    }
    if (rc.consecutiveFailures >= maxFailuresCap) {
      const retryCursor = retryCursorNodeId !== undefined ? retryCursorNodeId : nextNodeAfterPending;
      const early = handleBreakerTrigger(
        rc,
        "repeated_failures",
        `${rc.consecutiveFailures} consecutive failures`,
        { nodeId, tool: toolName, failures: rc.consecutiveFailures },
        retryCursor,
        breakerFrames,
        errEv.id,
        remainingProposals,
      );
      return {
        result: { ok: false, error: errMsg, eventId: errEv.id, earlyOutcome: early },
        earlyReturn: early,
      };
    }
    return { result: { ok: false, error: errMsg, eventId: errEv.id } };
  }

  if (opts.beforeToolResultCommit) {
    await opts.beforeToolResultCommit({
      tool: toolName,
      approvedEventId: approvedEv.id,
      proposalId: proposalEventId,
    });
  }

  const targetHash = verdict.abs ? hashCanonicalPath(verdict.abs) : null;
  const resultEffectClass = verdict.effectiveEffectClass ?? def.effectClass ?? "read";
  // Only effects need the unscrubbed path: the verifier and rollback skip effectClass "read" results.
  const targetManifestRef =
    verdict.abs && opts.stateDir && resultEffectClass !== "read" ? writeManifest(opts.stateDir, { abs: verdict.abs }) : null;
  // Fence and status are checked inside the tool.result transaction so neither can change in between.
  let fenceLost: { nonce: string; detail: string } | null = null;
  let liveStatus: string | null = null;
  let resEv: LogEvent;
  try {
    let okItems: TranscriptItem[] = [];
    resEv = withLogWriteRetry("tool.result.ok", () =>
      withEventTransaction(db, () => {
        const ev = appendEventGuarded(
          db,
          runId,
          "tool.result",
          {
            nodeId,
            proposalId: proposalEventId,
            approvedEventId: approvedEv.id,
            tool: toolName,
            effectClass: resultEffectClass,
            reversibility: effectiveReversibility,
            targetHash,
            targetManifestRef,
            humanApprovalId: approvalToUse ?? null,
            ok: true,
            output,
          },
          { parentId: approvedEv.id, actor: "tool" },
          () => {
            if (def.tier !== "read" && rc.activeLease) {
              const fence = checkWritePathFence(db, runId, rc.activeLease);
              if (!fence.ok) {
                fenceLost = { nonce: fence.nonce, detail: fence.detail };
                return fence.detail;
              }
            }
            const liveRunRow = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
            if (liveRunRow && ["interrupted", "cancelled", "failed", "timed_out"].includes(liveRunRow.status)) {
              liveStatus = liveRunRow.status;
              return liveRunRow.status;
            }
            return null;
          },
        );
        okItems = toolCallId ? appendToolResult(rc, toolCallId, true, output) : [];
        return ev;
      }),
    );
    noteAppended(rc, okItems);
  } catch (err) {
    if (!(err instanceof GuardRejected)) throw err;
    const lost = fenceLost as { nonce: string; detail: string } | null;
    if (lost) {
      const fence = recordFenceLost(db, runId, lost.nonce, lost.detail, approvedEv.id, proposalEventId);
      releaseActiveLeaseSafe(rc);
      const early: GraphRunOutcome = {
        runId,
        status: "failed",
        terminal: true,
        reason: "lease_superseded",
        state: Object.fromEntries(stateMap.entries()),
        events: safeReadRun(db, runId),
      };
      return {
        result: { ok: false, error: fence.reason, earlyOutcome: early },
        earlyReturn: early,
      };
    }
    const status = liveStatus as unknown as string;
    if (def.tier !== "read") {
      try {
        withLogWriteRetry("unconfirmed_effect.status", () =>
          appendEvent(
            db,
            runId,
            "unconfirmed_effect",
            {
              approvedEventId: approvedEv.id,
              proposalId: proposalEventId,
              tool: toolName,
              reason: `run_status_${status}_during_execution`,
            },
            { parentId: approvedEv.id, actor: "kernel" },
          ),
        );
      } catch {}
    }
    const early: GraphRunOutcome = {
      runId,
      status: status as GraphRunOutcome["status"],
      terminal: true,
      reason: status,
      state: Object.fromEntries(stateMap.entries()),
      events: safeReadRun(db, runId),
    };
    return {
      result: { ok: false, error: `run became ${status}`, earlyOutcome: early },
      earlyReturn: early,
    };
  }

  rc.consecutiveFailures = 0;
  pushObservation(observations, { tool: toolName, ok: true, output });
  stateMap.set("lastToolOutput", output);

  const sig = `${toolName}:${canonicalJson(formatted.logArgs)}`;
  const resultHash = sha256Hex(canonicalJson(stripEphemeralFields(output)));
  callHistory.push({ sig, resultHash });

  let identicalTailCount = 0;
  for (let i = callHistory.length - 1; i >= 0; i--) {
    if (callHistory[i].sig === sig && callHistory[i].resultHash === resultHash) {
      identicalTailCount++;
    } else {
      break;
    }
  }

  let twoStepCycleCount = 0;
  if (callHistory.length >= 4) {
    const a = callHistory[callHistory.length - 2];
    const b = callHistory[callHistory.length - 1];
    if (a.sig !== b.sig) {
      let pairs = 0;
      for (let i = callHistory.length - 2; i >= 0; i -= 2) {
        const curA = callHistory[i];
        const curB = callHistory[i + 1];
        if (
          curA &&
          curB &&
          curA.sig === a.sig &&
          curA.resultHash === a.resultHash &&
          curB.sig === b.sig &&
          curB.resultHash === b.resultHash
        ) {
          pairs++;
        } else {
          break;
        }
      }
      twoStepCycleCount = pairs;
    }
  }

  const effectiveRepeat = Math.max(identicalTailCount, twoStepCycleCount);
  if (effectiveRepeat === repeatedWarnCap) {
    withLogWriteRetry("loop.warn.repeated_call", () =>
      appendEvent(
        db,
        runId,
        "loop.warn",
        { reason: "repeated_call_warning", tool: toolName, count: effectiveRepeat },
        { actor: "kernel" },
      ),
    );
  } else if (effectiveRepeat <= 1) {
    markDistinctProgress(rc);
  }

  if (effectiveRepeat >= repeatedPauseCap) {
    const nextCursorOnRepeat =
      nextCursorNodeId !== undefined
        ? nextCursorNodeId
        : (desugared.edgesByFrom.get(nodeId)?.[0]?.to ?? nodeId);
    const early = handleBreakerTrigger(
      rc,
      "repeated_call",
      `repeated call (${effectiveRepeat}x) on ${toolName}`,
      { tool: toolName, count: effectiveRepeat },
      nextCursorOnRepeat,
      frames,
      resEv.id,
      remainingProposals,
    );
    return {
      result: { ok: true, output, eventId: resEv.id, earlyOutcome: early },
      earlyReturn: early,
    };
  }

  return {
    result: { ok: true, output, eventId: resEv.id },
  };
}
