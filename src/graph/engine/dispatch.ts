import { appendEvent, withEventTransaction, type LogEvent } from "../../core/event-log.ts";
import { recordNoChange } from "./no-change.ts";
import type { TranscriptItem } from "../../core/transcript.ts";
import { deepFreeze } from "../../core/freeze.ts";
import { check, type ConstraintSpec, type Verdict } from "../../gateway/gateway.ts";
import { editPolicyOf } from "../../providers/profiles.ts";
import { hashCanonicalPath, toolOutputSource, type Reversibility, type ToolContext } from "../../tools/contracts.ts";
import { captureAuthoredSnapshot, recordAuthoredAfterWrite, type AuthoredWriteSnapshot } from "../../skills/authored-write.ts";
import { checkGuideOutput } from "./guide-check.ts";
import { skillOpenCounts } from "../../skills/skill-events.ts";
import { touchedRelativePaths } from "../../skills/skill-paths.ts";
import type { SkillOpenWho } from "../../skills/skill-set.ts";
import { rcRegistry } from "./run-context.ts";
import { buildMcpToolContext, isMcpToolDef, mcpAllowedOf } from "./mcp-registry.ts";
import { getTool } from "../../tools/registry.ts";
import { argsForDeferredResumeCheck, formatProposalArgsForLog } from "../../tools/write_file.ts";
import type { ModelToolProposal } from "../nodes.ts";
import type { ToolDispatchResult } from "../runtime.ts";
import { handleBreakerTrigger, runWithInactivityTimeout, toolIdleBound } from "./guards.ts";
import { recordToolReadSet } from "../../tools/read-set.ts";
import { existsSync } from "node:fs";
import { afterCodeGraphTool } from "./code-graph-hooks.ts";
import { afterEditDiagnostics, beforeEditDiagnostics, reportLspFileChanges, type EditDiagnosticsSnapshot } from "./edit-diagnostics.ts";
import { readSetForDispatch } from "./read-set-scope.ts";
import { ASK_USER_TOOL, maybePauseForAskUser, maybeRecordAskUserAnswer } from "./ask-user.ts";
import { appendToolResult, noteAppended } from "./provider-turn.ts";
import { WatchdogTimeoutError, InterruptedError, withLogWriteRetry } from "./log-retry.ts";
import { failRunWithReason, failSingleToolDirect, finishInterrupted } from "./outcomes.ts";
import { pushObservation } from "./observations.ts";
import type { RunContext } from "./run-context.ts";
import type { CursorFrame, GraphRunOutcome, PendingProposalState } from "./types.ts";
import { buildPendingProposal, promoteDeferredPayload, stageDeferredPayload } from "./dispatch-pending.ts";
import type { PrefetchedRun } from "./batch-prefetch.ts";
import { handleGateVerdict } from "./dispatch-verdict.ts";
import { reviewCall } from "./dispatch-review.ts";
import {
  guideOutsideOpenRequest,
  isResumingMcpServerCard,
  isResumingOutsideCard,
  mcpOutsideOpenRequest,
  resolveOutsideOpenAsk,
  skillOutsideOpenRequest,
} from "./outside-open-ask.ts";
import { resolveHookAsk } from "./hook-ask.ts";
import { runAutoApprove } from "./hook-answer.ts";
import { runEditJanitors } from "./hook-janitor.ts";
import { checkChangedMcpTool, checkStaleMcpApproval } from "./mcp-gate.ts";
import { buildMcpCallCard } from "./mcp-card.ts";
import { noteMcpLostResult, recordMcpLostCall } from "./mcp-lost.ts";
import { McpCallUnconfirmed, McpConnectionLost } from "../../mcp/types.ts";
import { ensureWorkspaceLease, mustTakeLease } from "./dispatch-lease.ts";
import { warnBeforeFailureStop } from "./failure-warning.ts";
import { secondChance } from "./second-chance.ts";
import { commitToolResult } from "./dispatch-commit.ts";
import { capEventOutput } from "./event-output-cap.ts";
import {
  diffPrePostTreeChanges,
  diffWorkspaceAgainstCheckpoint,
  isForegroundRunCmdArgs,
  testCommandVerifier,
  recordModelWrittenPaths,
  shouldCheckpointWorkspace,
  settleWorkspace,
  takePostExecCheckpoint,
  takePreExecCheckpoint,
} from "./model-written.ts";
import { trackRepeatCall } from "./dispatch-repeat.ts";
import { queueReadRelevance } from "./ledger-relevance.ts";
import { proposeToolRules } from "./ledger-hooks.ts";
import { stopBackground } from "../../tools/run_cmd/background.ts";
import { applyTodoResult } from "./dispatch-todo.ts";
import { isTamperCheckedRunCmd, registerBackgroundPolicyWatch, snapshotPolicyFiles, type PolicyTamper } from "../../tools/run_cmd/policy-tamper.ts";
import { drainBackgroundPolicyTamper, handleRunCmdPolicyTamper } from "./dispatch-policy.ts";
import { applyToolsetResult, toolsetRequestError } from "./dispatch-toolset.ts";
import { planApprovedByHuman } from "../../gateway/plan-approval.ts";
import { makeScriptCaller, type ScriptCaller } from "../../codemode/caller.ts";
import { applyLedgerRules } from "./ledger-gate.ts";
import { hadLeaseWaitSince, lastEventSeq, runBodyguards } from "./hook-guard.ts";

function isRunCmdBackgroundEvent(output: unknown): output is {
  handle: string;
  pid: number;
  background: "run" | "detached";
  command?: string;
  stopped?: boolean;
  reason?: string;
  output?: string;
} {
  if (typeof output !== "object" || output === null) return false;
  const rec = output as Record<string, unknown>;
  return typeof rec.handle === "string" && (rec.background === "run" || rec.background === "detached");
}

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
  phase1Verdict?: Verdict,
  prefetchedRun?: PrefetchedRun,
): Promise<{
  result: ToolDispatchResult;
  earlyReturn?: GraphRunOutcome;
}> {
  const { db, opts, runId, desugared, stateMap, observations, trackedPaths, callHistory, repeatedWarnCap, repeatedPauseCap, maxFailuresCap } = rc;
  drainBackgroundPolicyTamper(rc);
  const askAnswer = maybeRecordAskUserAnswer(rc, toolName, existingProposalEventId, toolCallId);
  if (askAnswer) return askAnswer;
  const frozenArgs = deepFreeze(structuredClone(rawArgs));
  const formatted = formatProposalArgsForLog(toolName, frozenArgs);
  const isDeferred = Boolean(deferredResumeMeta) || formatted.deferred;
  const deferredSha256 = deferredResumeMeta?.contentSha256 ?? formatted.contentSha256;
  let proposalEventId = existingProposalEventId;

  const appendProposal = (): number =>
    appendEvent(
      db,
      runId,
      "tool.proposed",
      {
        nodeId,
        tool: toolName,
        args: formatted.logArgs,
        ...(rc.currentCaller?.kind === "script" ? { caller: rc.currentCaller } : {}),
        ...(formatted.deferred
          ? { deferred: true, contentSha256: formatted.contentSha256, bytes: formatted.bytes }
          : {}),
      },
      { actor: "model" },
    ).id;
  const ensureProposal = (): number => (proposalEventId ??= withLogWriteRetry("tool.proposed", appendProposal));
  // An allowed call logs its proposal with its approval, in one disk sync. Anything that writes, waits or stops before the approval must log it first.
  if (toolName === "run_cmd") ensureProposal();
  const askPause = toolName !== ASK_USER_TOOL ? undefined : maybePauseForAskUser(rc, {
    nodeId,
    toolName,
    args: frozenArgs,
    proposalEventId: ensureProposal(),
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
  const outsideApproverToUse = rc.singleUseOutsideApprover;
  rc.singleUseOutsideApprover = undefined;
  const outsideShownHashToUse = rc.singleUseOutsideHash;
  rc.singleUseOutsideHash = undefined;
  // R2: an answer to an MCP server card never answers the call itself; skills and guides behave as before.
  const isMcpServerResume = isResumingMcpServerCard(db, runId, outsideShownHashToUse, approvalToUse);
  const isHookCardResume = opts.hooks !== undefined && isResumingOutsideCard(db, runId, "hook", outsideShownHashToUse, approvalToUse);
  const isLspCardResume = opts.lsp !== undefined && isResumingOutsideCard(db, runId, "language-server", outsideShownHashToUse, approvalToUse);
  const callApprovalId = isMcpServerResume || isHookCardResume || isLspCardResume ? undefined : approvalToUse;

  const toolsetError = toolsetRequestError(rc, toolName, frozenArgs);
  const gateCheck = (): Verdict => toolsetError !== null
    ? { verdict: "deny" as const, reason: toolsetError }
    : check(toolName, deferredResumeMeta ? argsForDeferredResumeCheck(frozenArgs) : frozenArgs, {
    registry: rcRegistry(rc),
    mode: opts.mode,
    projectRoot: opts.projectRoot,
    outsideRootPolicy: opts.outsideRootPolicy,
    db,
    runId,
    readSet: readSetForDispatch(rc, nodeId),
    planEnvelope: rc.currentEnvelope,
    // Constraints declared by the sub-graphs now running apply on top of the graph's own; same-id
    // entries are all checked, so the tighter version wins.
    constraints: declaredConstraints(rc),
    humanApprovalId: callApprovalId,
    amendmentApproved: amendToUse,
    nodeReversibility,
    stateDir: opts.stateDir,
    harnessRoot: opts.harnessRoot,
    approvalsAllow: opts.approvalsAllow,
    autoTier: rc.desugared.tier === "auto",
    ...(rc.opts.projectGrants ? { projectGrants: rc.opts.projectGrants } : {}),
    ...(rc.opts.permissions ? { permissions: rc.opts.permissions } : {}),
    ...(opts.smart === true ? { smart: true as const } : {}),
    ...(opts.envelopeDefersToTable === true ? { envelopeDefersToTable: true as const } : {}),
    ...(opts.skills ? {
      refusedSkillFile: (abs: string) => opts.skills!.refusedFile(abs),
      allowedSkillRoots: opts.skills.allowedSkillRoots(),
    } : {}),
    ...(mcpAllowedOf(opts.mcp) ? { mcpAllowed: mcpAllowedOf(opts.mcp) } : {}),
    planHumanApproved: planApprovedByHuman(rc.db, rc.runId),
  });
  let execVerdict: Verdict;
  try {
    execVerdict = gateCheck();
  } catch (e) {
    ensureProposal();
    throw e;
  }
  let verdict =
    phase1Verdict?.verdict === "ask" && execVerdict.verdict === "allow" ? phase1Verdict : execVerdict;
  verdict = applyLedgerRules(rc, verdict, { nodeId, toolName, args: frozenArgs, proposalId: ensureProposal });
  const mayCheckMcpOutside =
    verdict.verdict === "allow" ||
    verdict.verdict === "ask" ||
    (verdict.verdict === "deny" && verdict.reason === `unknown tool: ${toolName}`);
  const outsideReq =
    (verdict.verdict === "allow"
      ? skillOutsideOpenRequest(rc, toolName, frozenArgs, {
          resumingOutsideAsk: outsideShownHashToUse !== undefined,
        }) ?? guideOutsideOpenRequest(rc, toolName, frozenArgs)
      : null) ?? (mayCheckMcpOutside ? mcpOutsideOpenRequest(rc, toolName, frozenArgs) : null);
  if (outsideReq) {
    const outsideVerdict = resolveOutsideOpenAsk(rc, outsideReq, {
      ...(approvalToUse !== undefined ? { approvalId: approvalToUse } : {}),
      ...(outsideShownHashToUse !== undefined ? { shownHash: outsideShownHashToUse } : {}),
      ...(outsideApproverToUse !== undefined ? { approver: outsideApproverToUse } : {}),
    });
    if (outsideVerdict) {
      verdict = outsideVerdict;
    } else if (outsideReq.kind === "mcp-server" && verdict.verdict === "deny" && verdict.reason === `unknown tool: ${toolName}`) {
      execVerdict = gateCheck();
      verdict = phase1Verdict?.verdict === "ask" && execVerdict.verdict === "allow" ? phase1Verdict : execVerdict;
      verdict = applyLedgerRules(rc, verdict, { nodeId, toolName, args: frozenArgs, proposalId: ensureProposal });
    }
  }
  let mcpDefHash: string | undefined;
  const calledDef = getTool(rcRegistry(rc), toolName);
  if (calledDef?.mcp && !verdict.outsideItem) {
    mcpDefHash = opts.mcp?.toolState(toolName)?.state.defHash ?? calledDef.mcp.defHash;
  }
  if (verdict.verdict !== "deny" || opts.mode === "plan") {
    const changed = checkChangedMcpTool(rc, toolName, verdict, callApprovalId);
    if (changed) {
      verdict = changed.verdict;
      mcpDefHash = changed.mcpDefHash;
    } else if (verdict.verdict !== "deny") {
      const stale = checkStaleMcpApproval(rc, toolName, calledDef, verdict, callApprovalId);
      if (stale) {
        verdict = stale.verdict;
        mcpDefHash = stale.mcpDefHash;
      }
    }
  }
  if (opts.hooks && !verdict.outsideItem && verdict.verdict !== "deny") {
    const hookAskVerdict = resolveHookAsk(rc, {
      nodeId,
      toolName,
      ensureProposal,
      ...(approvalToUse !== undefined ? { approvalId: approvalToUse } : {}),
      ...(outsideShownHashToUse !== undefined ? { shownHash: outsideShownHashToUse } : {}),
      ...(outsideApproverToUse !== undefined ? { approver: outsideApproverToUse } : {}),
    });
    if (hookAskVerdict) verdict = hookAskVerdict;
  }
  if (verdict.verdict !== "allow" || isDeferred || !calledDef || mustTakeLease(rc, calledDef, verdict)) ensureProposal();

  if (opts.hooks && !verdict.outsideItem && verdict.verdict === "ask") {
    verdict = await runAutoApprove(rc, verdict, {
      nodeId,
      toolName,
      args: frozenArgs,
      isMcp: calledDef?.mcp !== undefined,
      proposalEventId,
      isVerification: rc.desugared.nodes.get(nodeId)?.kind === "verify",
    });
  }
  if (!verdict.outsideItem) {
    try {
      verdict = await reviewCall(rc, verdict, {
        nodeId, tool: toolName, args: frozenArgs, calledDef, toolCallId, proposalEventId, unattended: desugared.tier === "auto",
      });
    } catch (e) {
      if (e instanceof InterruptedError) {
        const early = finishInterrupted(rc, e.message, proposalEventId);
        return { result: { ok: false, error: e.message, earlyOutcome: early }, earlyReturn: early };
      }
      throw e;
    }
    if (rc.opts.signal?.aborted) {
      const msg = "interrupted while the reviewer checked this call";
      const early = finishInterrupted(rc, msg, proposalEventId);
      return { result: { ok: false, error: msg, earlyOutcome: early }, earlyReturn: early };
    }
  }
  if (verdict.verdict === "ask" && !verdict.outsideItem && calledDef?.mcp) {
    const info = opts.mcp?.toolState(toolName);
    const existing = verdict.outsideItemCard ?? [];
    const extraLines = existing.filter(
      (l) => !l.startsWith("Server: ") && !l.startsWith("Tool: "),
    );
    verdict = {
      ...verdict,
      outsideItemCard: buildMcpCallCard(calledDef.mcp.server, toolName, frozenArgs, {
        schema: info?.state.definition.inputSchema,
        ...(extraLines.length > 0 ? { extraLines } : {}),
      }),
    };
  }

  const deferredProposalId = deferredResumeMeta?.proposalEventId ?? proposalEventId;
  const stageDeferredIfNeeded = (): void =>
    stageDeferredPayload({ rc, verdict, formatted, frozenArgs, proposalEventId, deferredResumeMeta });

  const nextNodeAfterPending =
    nextCursorNodeId !== undefined
      ? nextCursorNodeId
      : (desugared.edgesByFrom.get(nodeId)?.[0]?.to ?? null);

  const buildPendingState = (): PendingProposalState =>
    buildPendingProposal({
      proposalEventId,
      nodeId,
      toolName,
      formatted,
      frozenArgs,
      isDeferred,
      deferredSha256,
      verdict,
      stopReasonAfterPending,
      remainingProposals,
      deferredResumeMeta,
      nodeReversibility,
      toolCallId,
      caller: rc.currentCaller,
    });

  const gateInput = {
    rc,
    toolCallId,
    verdict,
    nodeId,
    toolName,
    proposalEventId,
    isDeferred,
    deferredProposalId,
    nextNodeAfterPending,
    retryCursorNodeId,
    frames,
    breakerFrames,
    remainingProposals,
    stageDeferredIfNeeded,
    buildPendingState,
    frozenArgs,
    formatted,
    resumed: deferredResumeMeta !== undefined,
    ...(mcpDefHash !== undefined ? { mcpDefHash } : {}),
  };
  const gated = handleGateVerdict(gateInput);
  if (gated) return gated;

  const def = getTool(rcRegistry(rc), toolName);
  if (!def) {
    return handleGateVerdict({
      ...gateInput,
      verdict: { verdict: "deny", reason: `unknown tool: ${toolName}` },
    })!;
  }
  const effectiveReversibility: Reversibility =
    verdict.reversibility === "irreversible" || nodeReversibility === "irreversible"
      ? "irreversible"
      : nodeReversibility === "compensable"
        ? "compensable"
        : (verdict.reversibility ?? def.reversibility ?? "reversible");
  if (opts.hooks) {
    const guardBlocked = await runBodyguards(rc, {
      nodeId,
      toolName,
      args: frozenArgs,
      path: verdict.abs ?? null,
      proposalEventId: ensureProposal(),
      toolCallId,
      isDeferred,
      deferredProposalId,
    });
    if (guardBlocked) return guardBlocked;
  }
  const preLeaseSeq = opts.hooks && mustTakeLease(rc, def, verdict) ? lastEventSeq(rc) : -1;
  const leased = await ensureWorkspaceLease({
    rc,
    def,
    verdict,
    nodeId,
    toolName,
    frozenArgs,
    isDeferred,
    deferredProposalId,
    proposalEventId,
    nextNodeAfterPending,
    frames,
    stageDeferredIfNeeded,
    buildPendingState,
  });
  if (leased && "stale" in leased) return handleGateVerdict({ ...gateInput, verdict: { ...verdict, verdict: "deny", reason: leased.stale } })!;
  if (leased) return leased;

  const effectiveArgs = promoteDeferredPayload({
    rc,
    verdict,
    frozenArgs,
    isDeferred,
    deferredSha256,
    deferredProposalId,
    deferredResumeMeta,
  });
  if (opts.hooks && (effectiveArgs !== frozenArgs || (preLeaseSeq >= 0 && hadLeaseWaitSince(rc, preLeaseSeq)))) {
    const rechecked = await runBodyguards(rc, {
      nodeId,
      toolName,
      args: effectiveArgs,
      path: verdict.abs ?? null,
      proposalEventId: ensureProposal(),
      toolCallId,
      isDeferred,
      deferredProposalId,
    });
    if (rechecked) return rechecked;
  }

  const appendApproval = (proposalId: number): LogEvent =>
    appendEvent(
      db,
      runId,
      "tool.approved",
      {
        nodeId,
        proposalId,
        tool: toolName,
        tier: def.tier,
        effectClass: verdict.effectiveEffectClass ?? def.effectClass ?? "read",
        ...(def.effectClass && verdict.effectiveEffectClass && verdict.effectiveEffectClass !== def.effectClass
          ? { promotedFromEffectClass: def.effectClass }
          : {}),
        reversibility: effectiveReversibility,
        args: formatted.logArgs,
        absHash: verdict.abs ? hashCanonicalPath(verdict.abs) : null,
        humanApprovalId: callApprovalId ?? null,
        ...(verdict.autoApprovedBy ? { autoApprovedBy: verdict.autoApprovedBy } : {}),
        ...(verdict.reviewReason ? { reviewReason: verdict.reviewReason } : {}),
        ...(verdict.reviewerModel ? { reviewerModel: verdict.reviewerModel } : {}),
        ...(verdict.grantEventId !== undefined ? { grantEventId: verdict.grantEventId } : {}),
        ...(verdict.policyGrant ? { policyGrant: verdict.policyGrant } : {}),
        ...(verdict.permission ? { permission: verdict.permission } : {}),
        ...(rc.program !== undefined ? { program: rc.program } : {}),
        ...(rc.currentCaller?.kind === "script" ? { caller: rc.currentCaller } : {}),
      },
      { parentId: proposalId, actor: "kernel" },
    );
  const approvedEv = withLogWriteRetry("tool.approved", () =>
    proposalEventId !== undefined ? appendApproval(proposalEventId) : withEventTransaction(db, () => appendApproval(appendProposal())),
  );
  proposalEventId ??= approvedEv.parent_id!;

  if (verdict.abs) {
    trackedPaths.add(verdict.abs);
  }

  let output: unknown;
  let skillOpened: { name: string; hash: string; who: SkillOpenWho } | undefined;
  let authoredSnap: AuthoredWriteSnapshot | null = null;
  let diagSnap: EditDiagnosticsSnapshot | null = null;
  let preExecManifestRef: string | null = null;
  const effectiveAllowedRoots = verdict.planCarve
    ? [verdict.planCarve]
    : verdict.autoRoot
      ? [verdict.autoRoot]
      : opts.outsideRootPolicy?.allowedRoots;
  const policyTamperChecked = isTamperCheckedRunCmd(toolName, frozenArgs, verdict.classification?.readOnly);
  const policySnap = policyTamperChecked ? snapshotPolicyFiles(opts.projectRoot, opts.stateDir) : null;
  const policyHumanApproved = callApprovalId != null;
  const checkForegroundPolicyTamper = (): PolicyTamper[] =>
    policySnap
      ? handleRunCmdPolicyTamper({
          rc,
          nodeId,
          toolName,
          proposalEventId,
          approvedEventId: approvedEv.id,
          snap: policySnap,
          humanApproved: policyHumanApproved,
        })
      : [];
  const scriptCaller: ScriptCaller | undefined =
    toolName === "run_script" ? makeScriptCaller(rc, nodeId, toolCallId ?? `proposal-${proposalEventId}`) : undefined;
  const byScript = rc.currentCaller?.kind === "script";
  const taintLookup = (tool: string, a: unknown): boolean => {
    const t = getTool(rcRegistry(rc), tool);
    return t !== undefined && toolOutputSource(t, a) === "external";
  };
  try {
    if (shouldCheckpointWorkspace(def, frozenArgs, opts.projectRoot, verdict.classification)) {
      await settleWorkspace(opts.projectRoot, opts.stateDir);
      try {
        preExecManifestRef = takePreExecCheckpoint({
          db,
          runId,
          registry: rcRegistry(rc),
          projectRoot: opts.projectRoot,
          allowedRoots: effectiveAllowedRoots,
          stateDir: opts.stateDir,
          harnessRoot: opts.harnessRoot,
        });
      } catch (e) {
        throw new Error(`PRE_EXEC checkpoint failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const editPolicy = opts.profile ? editPolicyOf(opts.profile) : undefined;
    const guideCtx =
      toolName === "guide" && opts.guides
        ? {
            guides: opts.guides,
            ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
            guideCheck: (info: { name: string; description: string; scrubbedText: string; hash: string; signal?: AbortSignal }) =>
              checkGuideOutput(rc, nodeId, info),
          }
        : undefined;
    const skillCtx = opts.skills
      ? {
          refusedSkillFile: (abs: string) => opts.skills!.refusedFile(abs),
          ...(toolName === "read_file" ? { allowedSkillRoots: opts.skills.allowedSkillRoots() } : {}),
          ...(toolName === "skill"
            ? {
                skills: opts.skills,
                touchedPaths: touchedRelativePaths(rc.transcript ?? [], opts.projectRoot),
                skillOpens: skillOpenCounts(rc.db, runId),
                onSkillOpened: (info: { name: string; hash: string; who: SkillOpenWho }) => {
                  skillOpened = info;
                },
              }
            : {}),
        }
      : undefined;
    const warnAuthored = (message: string): void => {
      try {
        appendEvent(db, runId, "loop.warn", { kind: "skill_authored", message }, { actor: "kernel" });
      } catch {}
    };
    authoredSnap = captureAuthoredSnapshot({
      toolName,
      args: effectiveArgs,
      abs: verdict.abs,
      projectRoot: opts.projectRoot,
      stateDir: verdict.planCarve ? undefined : opts.stateDir,
      ...(opts.skills ? { authoredStore: opts.skills.authoredStore } : {}),
      onWarning: warnAuthored,
    });
    diagSnap = await beforeEditDiagnostics(rc, { nodeId, toolName, abs: verdict.abs, ensureProposal });
    output = await runWithInactivityTimeout(rc, `tool(${toolName})`, (watchSignal) => {
      const toolSignal = AbortSignal.any(rc.opts.signal ? [watchSignal, rc.opts.signal] : [watchSignal]);
      const mcpCtx = buildMcpToolContext(rc, nodeId, def, toolSignal);
      return prefetchedRun !== undefined && !isMcpToolDef(def) && execVerdict.verdict === "allow" && prefetchedRun.abs === execVerdict.abs
        ? prefetchedRun.promise
        : Promise.resolve(
            def.run(effectiveArgs, {
              projectRoot: opts.projectRoot,
              abs: verdict.abs,
              allowedRoots: effectiveAllowedRoots,
              stateDir: verdict.planCarve ? undefined : opts.stateDir,
              harnessRoot: opts.harnessRoot,
              runId,
              log: rc.db,
              allowedTools: rc.currentEnvelope.allowedTools,
              knownTools: [...rcRegistry(rc).tools.keys()],
              ...(opts.scratchDir ? { scratchDir: opts.scratchDir } : {}),
              ...(editPolicy !== undefined ? { editPolicy } : {}),
              approvedBy:
                callApprovalId ??
                verdict.autoApprovedBy ??
                (verdict.grantEventId !== undefined ? `grant:${verdict.grantEventId}` : undefined) ??
                (verdict.policyGrant ? `policy:${verdict.policyGrant.index}` : null),
              signal: toolSignal,
              ...(opts.codeGraph?.enabled && opts.codeGraph.seenReads !== false && !byScript ? { seen: rc.seenReads } : {}),
              ...(scriptCaller ? { script: scriptCaller } : {}),
              ...(byScript ? { inScript: true } : {}),
              ...(skillCtx ?? {}),
              ...(guideCtx ?? {}),
              ...(mcpCtx ?? {}),
              taintLookup,
            }),
          );
    }, toolIdleBound(def, effectiveArgs));
    const foregroundTamper = checkForegroundPolicyTamper();
    if (foregroundTamper.length > 0) {
      throw new Error(
        `run_cmd wrote policy file(s) without human approval; the write was reverted: ${foregroundTamper.map((t) => t.path).join(", ")}`,
      );
    }
  } catch (e) {
    if (preExecManifestRef !== null) {
      const failedVerifier = testCommandVerifier(toolName, frozenArgs, undefined, true);
      await settleWorkspace(opts.projectRoot, opts.stateDir);
      try {
        takePostExecCheckpoint({
          db,
          runId,
          projectRoot: opts.projectRoot,
          allowedRoots: effectiveAllowedRoots,
          stateDir: opts.stateDir,
          harnessRoot: opts.harnessRoot,
          ...(failedVerifier ? { verifier: failedVerifier } : {}),
          registry: rcRegistry(rc),
        });
      } catch (postErr) {
        try {
          appendEvent(
            db,
            runId,
            "checkpoint.failed",
            { label: failedVerifier ? "POST_VERIFIER" : "POST_EXEC", error: postErr instanceof Error ? postErr.message : String(postErr) },
            { actor: "kernel" },
          );
        } catch {}
      }
    }
    scriptCaller?.close();
    await scriptCaller?.drain();
    const stopped = scriptCaller?.stopped();
    if (stopped) return { result: { ok: false, error: "run_script stopped: the run was paused", earlyOutcome: stopped }, earlyReturn: stopped };
    if ((e instanceof McpConnectionLost || e instanceof McpCallUnconfirmed) && def.mcp !== undefined) {
      const lost = recordMcpLostCall({
        rc,
        def,
        toolName,
        effectClass: verdict.effectiveEffectClass ?? def.effectClass ?? "opaque",
        approvedEventId: approvedEv.id,
        proposalEventId,
        toolCallId,
        detail: e.message || undefined,
      });
      return { result: { ok: false, error: lost.message, eventId: lost.event.id } };
    }
    if (e instanceof InterruptedError) {
      const interruptedTamper = checkForegroundPolicyTamper();
      const baseMsg =
        interruptedTamper.length > 0
          ? `${e.message} (policy file write reverted: ${interruptedTamper.map((t) => t.path).join(", ")})`
          : e.message;
      const interruptedMsg =
        def.mcp !== undefined ? noteMcpLostResult(rc, def, toolName, toolCallId, "cancelled") : baseMsg;
      const early = finishInterrupted(rc, interruptedMsg, approvedEv.id);
      return {
        result: { ok: false, error: interruptedMsg, earlyOutcome: early },
        earlyReturn: early,
      };
    }
    if (e instanceof WatchdogTimeoutError && !byScript) {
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
      const retryCursor =
        def.mcp !== undefined
          ? nextNodeAfterPending
          : retryCursorNodeId !== undefined
            ? retryCursorNodeId
            : nextNodeAfterPending;
      const watchdogFrames = def.mcp !== undefined ? frames : breakerFrames;
      const watchdogTamper = checkForegroundPolicyTamper();
      const baseWatchdogMsg =
        watchdogTamper.length > 0
          ? `${e.message} (policy file write reverted: ${watchdogTamper.map((t) => t.path).join(", ")})`
          : e.message;
      const watchdogMsg =
        def.mcp !== undefined ? noteMcpLostResult(rc, def, toolName, toolCallId, "timed out") : baseWatchdogMsg;
      if (def.mcp !== undefined) {
        pushObservation(observations, { tool: toolName, ok: false, error: watchdogMsg });
      }
      const early = handleBreakerTrigger(
        rc,
        "no_progress",
        watchdogMsg,
        { nodeId, tool: toolName, reason: watchdogMsg },
        retryCursor,
        watchdogFrames,
        approvedEv.id,
        remainingProposals,
      );
      return {
        result: { ok: false, error: watchdogMsg, earlyOutcome: early },
        earlyReturn: early,
      };
    }
    let errMsg = e instanceof Error ? e.message : String(e);
    {
      const failureTamper = checkForegroundPolicyTamper();
      if (failureTamper.length > 0) {
        errMsg = `${errMsg} (policy file write reverted: ${failureTamper.map((t) => t.path).join(", ")})`;
      }
    }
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
            error: capEventOutput(db, errMsg),
            ...(rc.currentCaller?.kind === "script" ? { caller: rc.currentCaller } : {}),
          },
          { parentId: approvedEv.id, actor: "tool" },
        );
        errItems = toolCallId ? appendToolResult(rc, toolCallId, false, errMsg, toolOutputSource(def, frozenArgs), def.fold) : [];
        return ev;
      }),
    );
    noteAppended(rc, errItems);
    rc.consecutiveFailures++;
    pushObservation(observations, { tool: toolName, ok: false, error: errMsg });
    const directFail = byScript ? null : failSingleToolDirect(rc, nodeId, errMsg, errEv.id);
    if (directFail) {
      return {
        result: { ok: false, error: errMsg, eventId: errEv.id, earlyOutcome: directFail },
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

  scriptCaller?.close();
  await scriptCaller?.drain();
  const scriptStopped = scriptCaller?.stopped();
  if (scriptStopped) return { result: { ok: false, error: "run_script stopped: the run was paused", earlyOutcome: scriptStopped }, earlyReturn: scriptStopped };

  if (opts.beforeToolResultCommit) {
    await opts.beforeToolResultCommit({
      tool: toolName,
      approvedEventId: approvedEv.id,
      proposalId: proposalEventId,
    });
  }
  output = await afterEditDiagnostics(rc, diagSnap, { nodeId, toolName, abs: verdict.abs, output, ensureProposal });

  const committed = commitToolResult({
    rc,
    def,
    verdict,
    nodeId,
    toolName,
    args: frozenArgs,
    output,
    effectiveReversibility,
    approvalToUse: callApprovalId,
    proposalEventId,
    approvedEv,
    toolCallId,
    taintLookup,
  });
  if (!("resEv" in committed)) return { result: committed.result, earlyReturn: committed.earlyReturn };
  const resEv = committed.resEv;
  if (skillOpened) {
    appendEvent(db, runId, "skill.opened", skillOpened, { parentId: resEv.id, actor: "kernel" });
  }
  recordAuthoredAfterWrite(authoredSnap, output, {
    runId,
    ...(opts.skills ? { authoredStore: opts.skills.authoredStore } : {}),
    onWarning: (message: string) => {
      try {
        appendEvent(db, runId, "loop.warn", { kind: "skill_authored", message }, { actor: "kernel" });
      } catch {}
    },
  });
  applyTodoResult(rc, toolName, effectiveArgs);
  applyToolsetResult(rc, toolName, effectiveArgs);
  if (verdict.abs && !byScript) recordToolReadSet(rc.readSet, toolName, verdict.abs, output);
  if (!byScript) afterCodeGraphTool(rc, toolName, effectiveArgs, output, verdict.abs);
  if (!byScript) proposeToolRules(rc, toolName, effectiveArgs, output, verdict.abs, verdict.effectiveEffectClass ?? def.effectClass, committed.external);
  recordModelWrittenPaths(rc.modelWritten, toolName, verdict.abs, output);
  if (opts.hooks) {
    const janitorStopped = await runEditJanitors(rc, {
      toolName,
      verdictAbs: verdict.abs,
      output,
      allowedRoots: effectiveAllowedRoots,
      approvedEventId: approvedEv.id,
    });
    if (janitorStopped) return janitorStopped;
  }
  if (preExecManifestRef !== null) {
    let postTree: string | null = null;
    const verifier = testCommandVerifier(toolName, frozenArgs, output, false);
    await settleWorkspace(opts.projectRoot, opts.stateDir);
    try {
      postTree = takePostExecCheckpoint({
        db,
        runId,
        projectRoot: opts.projectRoot,
        allowedRoots: effectiveAllowedRoots,
        stateDir: opts.stateDir,
        harnessRoot: opts.harnessRoot,
        ...(verifier ? { verifier } : {}),
        registry: rcRegistry(rc),
      }).worldFingerprint;
    } catch (postErr) {
      try {
        appendEvent(
          db,
          runId,
          "checkpoint.failed",
          { label: verifier ? "POST_VERIFIER" : "POST_EXEC", error: postErr instanceof Error ? postErr.message : String(postErr) },
          { actor: "kernel" },
        );
      } catch {}
    }
    if (toolName === "run_cmd" && isForegroundRunCmdArgs(frozenArgs)) {
      try {
        const treeChanges =
          postTree === null
            ? null
            : diffPrePostTreeChanges({ stateDir: opts.stateDir, preManifestRef: preExecManifestRef, postTree });
        const viaTrees = treeChanges === null ? null : treeChanges.map((c) => c.abs);
        if (viaTrees !== null && viaTrees.length === 0) {
          recordNoChange(rc, nodeId, resEv.id, verdict.effectiveEffectClass ?? def.effectClass, {
            outsideWrite: verdict.classification?.outsideWrite,
            inProjectRoot: verdict.inProjectRoot,
            command: (frozenArgs as { command?: unknown }).command,
          });
        }
        const changedAbs =
          viaTrees ??
          diffWorkspaceAgainstCheckpoint({
            stateDir: opts.stateDir,
            manifestRef: preExecManifestRef,
            harnessRoot: opts.harnessRoot,
          });
        for (const abs of changedAbs) rc.modelWritten.add(abs);
        reportLspFileChanges(
          rc,
          treeChanges ?? changedAbs.map((abs) => ({ abs, type: existsSync(abs) ? ("changed" as const) : ("deleted" as const) })),
        );
      } catch {}
    }
  }

  if (toolName === "run_cmd" && isRunCmdBackgroundEvent(output)) {
    const bgCtx: ToolContext = {
      projectRoot: opts.projectRoot,
      stateDir: opts.stateDir,
      runId,
      ...(opts.scratchDir ? { scratchDir: opts.scratchDir } : {}),
    };
    try {
      if (output.stopped === true && typeof output.reason === "string") {
        withLogWriteRetry("process.stopped", () =>
          appendEvent(
            db,
            runId,
            "process.stopped",
            { handle: output.handle, pid: output.pid, reason: output.reason },
            { parentId: resEv.id, actor: "kernel" },
          ),
        );
      } else if (typeof output.output !== "string" && typeof output.command === "string") {
        withLogWriteRetry("process.started", () =>
          appendEvent(
            db,
            runId,
            "process.started",
            { handle: output.handle, pid: output.pid, background: output.background, command: output.command },
            { parentId: resEv.id, actor: "kernel" },
          ),
        );
        if (policySnap) {
          registerBackgroundPolicyWatch(output.handle, {
            runId,
            projectRoot: opts.projectRoot,
            snap: policySnap,
            humanApproved: policyHumanApproved,
            eventLogged: false,
            exitTamper: [],
          });
        }
      }
    } catch (e) {
      if (output.stopped !== true) {
        try {
          await stopBackground(output.handle, "log_failed", bgCtx);
        } catch {}
      }
      throw e;
    }
  }

  queueReadRelevance(rc, toolName, output);
  const repeated = trackRepeatCall({
    rc,
    nodeId,
    toolName,
    formatted,
    output,
    resEventId: resEv.id,
    nextCursorNodeId,
    frames,
    remainingProposals,
  });
  if (repeated) return repeated;

  return {
    result: { ok: true, output, eventId: resEv.id },
  };
}
