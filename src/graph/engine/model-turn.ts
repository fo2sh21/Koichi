import { appendEvent, withEventTransaction } from "../../core/event-log.ts";
import { writeManifest } from "../../core/state-dir.ts";
import { desugarManifest, type DesugaredGraph, type DesugaredNode } from "../desugar.ts";
import { getPinnedConstraints } from "../../gateway/gateway.ts";
import { effectClassOf } from "../../tools/contracts.ts";
import { getTool } from "../../tools/registry.ts";
import { validateAmendmentConstraints, verifyStaticMaxSurface } from "../gate.ts";
import type { GraphManifestSpec } from "../nodes.ts";
import type { ModelTurnKernelOutcome, ModelTurnKernelRequest, SealedNodeRuntime } from "../runtime.ts";
import { dispatchBatch } from "./batch.ts";
import { fewerStops } from "./fewer-stops.ts";
import { governBeforeTurn } from "./govern-turn.ts";
import { brokenResultText, noteTextToolCall } from "./mangled-calls.ts";
import { nudgeListCheck, nudgeOpenTodos } from "./open-todo-nudge.ts";
import { appendToolResult, isUnknownTurnCost, noteAppended, ProviderTurnError, sendModelTurn, type SentTurn } from "./provider-turn.ts";
import { checkBudgetBeforeTurn, checkWatchdog, handleBreakerTrigger, markDistinctProgress, runWithInactivityTimeout } from "./guards.ts";
import { checkQuotaBeforeTurn } from "./quota-check.ts";
import { maybeSwapToolsets } from "./toolset-swap.ts";
import { canonicalJson, InterruptedError, WatchdogTimeoutError, withLogWriteRetry } from "./log-retry.ts";
import { failRunWithReason, finishInterrupted, saveCursorAndPause } from "./outcomes.ts";
import { cloneFramesList, markInnermostLoopCompleted, rcRegistry, type RunContext } from "./run-context.ts";
import { warnBeforeFailureStop } from "./failure-warning.ts";
import { secondChance } from "./second-chance.ts";
import { pushObservation } from "./observations.ts";
import type { CursorFrame, GraphRunOutcome, SubgraphStackFrame } from "./types.ts";

export interface ModelTurnSite {
  graph: DesugaredGraph;
  node: DesugaredNode;
  frames: CursorFrame[];
  enclosingLoopFrameIndex: number;
  nestingDepth: number;
  defaultNextInGraph: string | null;
  computeTopSavedCursor: (nextInThisGraph: string | null, targetFrames?: CursorFrame[]) => string | null;
  executeGraphInstance: (
    graph: DesugaredGraph,
    startNodeId: string | null,
    frames: CursorFrame[],
    isLoopBody?: boolean,
    nestingDepth?: number,
  ) => Promise<{ outcome?: GraphRunOutcome; branchSignal?: string }>;
}

export async function executeModelTurn(
  rc: RunContext,
  site: ModelTurnSite,
  req: ModelTurnKernelRequest,
  nodeRt: SealedNodeRuntime,
): Promise<ModelTurnKernelOutcome> {
  const { db, opts, runId, desugared, stateMap, observations, activeSubgraphs, maxFailuresCap } = rc;
  const { graph, node, frames, enclosingLoopFrameIndex, nestingDepth, defaultNextInGraph, computeTopSavedCursor, executeGraphInstance } = site;
  const preTurnFrames = frames.map((f) => ({ ...f }));
  let preTurnCursor: string | null;
  if (req.isLoopInline) {
    if (enclosingLoopFrameIndex >= 0 && enclosingLoopFrameIndex < preTurnFrames.length) {
      preTurnFrames[enclosingLoopFrameIndex].bodyNodeId = node.id;
    }
    if (preTurnFrames.length > 0) {
      preTurnFrames[preTurnFrames.length - 1].iteration = req.iteration ?? 0;
    }
    preTurnCursor = preTurnFrames[0]?.nodeId ?? node.id;
  } else {
    preTurnCursor = computeTopSavedCursor(node.id, preTurnFrames);
  }

  const preBudget = checkBudgetBeforeTurn(rc, preTurnCursor, preTurnFrames);
  if (preBudget) return { ok: false, earlyOutcome: preBudget };

  let preQuota: GraphRunOutcome | null;
  try {
    preQuota = await runWithInactivityTimeout(
      rc,
      `quota(${node.id})`,
      () => checkQuotaBeforeTurn(rc, preTurnCursor, preTurnFrames),
      { freshWindow: true },
    );
  } catch (e) {
    if (!(e instanceof WatchdogTimeoutError)) throw e;
    preQuota = handleBreakerTrigger(rc, "no_progress", e.message, { nodeId: node.id, reason: e.message }, preTurnCursor, preTurnFrames);
  }
  if (preQuota) return { ok: false, earlyOutcome: preQuota };

  const provider = opts.provider;
  if (!provider) {
    return {
      ok: false,
      earlyOutcome: failRunWithReason(
        rc,
        "execution_error",
        `${node.kind} node '${node.id}' requires a provider in GraphExecutorOptions`,
        null,
        "missing_provider",
      ),
    };
  }

  const governed = await governBeforeTurn(rc, provider, node.id, preTurnCursor, preTurnFrames);
  if (governed) return { ok: false, earlyOutcome: governed };

  const postGovernBudget = checkBudgetBeforeTurn(rc, preTurnCursor, preTurnFrames);
  if (postGovernBudget) return { ok: false, earlyOutcome: postGovernBudget };

  let swapped: GraphRunOutcome | null;
  try {
    swapped = await runWithInactivityTimeout(
      rc,
      `toolset-swap(${node.id})`,
      (signal) => maybeSwapToolsets(rc, provider, node.id, signal, preTurnCursor, preTurnFrames),
      { freshWindow: true },
    );
  } catch (e) {
    if (!(e instanceof WatchdogTimeoutError)) throw e;
    swapped = handleBreakerTrigger(rc, "no_progress", e.message, { nodeId: node.id, reason: e.message }, preTurnCursor, preTurnFrames);
  }
  if (swapped) return { ok: false, earlyOutcome: swapped };

  let sent: SentTurn;
  while (true) {
    try {
      sent = await runWithInactivityTimeout(rc, `model(${node.id})`, (signal) => sendModelTurn(rc, provider, node.id, req.prompt, signal));
      break;
    } catch (e) {
      if (e instanceof InterruptedError) {
        return { ok: false, earlyOutcome: finishInterrupted(rc, e.message) };
      }
      if (e instanceof WatchdogTimeoutError && !rc.stallRetryUsed) {
        // Persist across turns until real progress clears it, so repeated no-op turns cannot retry forever.
        markDistinctProgress(rc);
        rc.stallRetryUsed = true;
        appendEvent(db, runId, "loop.warn", { reason: "model_stall_retry", kind: "model_stall_retry", nodeId: node.id, error: e.message }, { actor: "kernel" });
        continue;
      }
      if (e instanceof WatchdogTimeoutError) {
        return {
          ok: false,
          earlyOutcome: handleBreakerTrigger(
            rc,
            "no_progress",
            e.message,
            { nodeId: node.id, reason: e.message },
            preTurnCursor,
            preTurnFrames,
          ),
        };
      }
      if (e instanceof ProviderTurnError && e.fatal) {
        const detail = { nodeId: node.id, kind: e.error.kind, ...(e.error.status !== undefined ? { status: e.error.status } : {}), ...(e.error.retryAfterMs !== undefined ? { retryAfterMs: e.error.retryAfterMs } : {}) };
        if (desugared.tier === "auto") {
          return { ok: false, earlyOutcome: failRunWithReason(rc, "provider_error", e.message, null, e.error.kind) };
        }
        return {
          ok: false,
          earlyOutcome: saveCursorAndPause(rc, "provider_error", { summary: e.message, ...detail }, preTurnCursor, preTurnFrames, null),
        };
      }
      const msg = e instanceof Error ? e.message : String(e);
      rc.consecutiveFailures++;
      pushObservation(observations, { kind: "model_error", nodeId: node.id, error: msg });
      withLogWriteRetry("loop.warn.model_error", () =>
        appendEvent(
          db,
          runId,
          "loop.warn",
          {
            reason: "model_error",
            kind: "model_error",
            nodeId: node.id,
            ...(req.iteration !== undefined ? { iteration: req.iteration } : {}),
            error: msg,
            attempt: rc.consecutiveFailures,
          },
          { actor: "kernel" },
        ),
      );
      if (rc.consecutiveFailures >= maxFailuresCap) {
        return {
          ok: false,
          earlyOutcome: handleBreakerTrigger(
            rc,
            "repeated_failures",
            msg,
            { nodeId: node.id, failures: rc.consecutiveFailures, error: msg },
            preTurnCursor,
            preTurnFrames,
          ),
        };
      }
      const retryWd = checkWatchdog(rc, preTurnCursor, preTurnFrames);
      if (retryWd) {
        return { ok: false, earlyOutcome: retryWd };
      }
    }
  }

  const nudge = nudgeOpenTodos(rc, node.id, sent.turn);
  const listNudge = nudge.turn === sent.turn ? nudgeListCheck(rc, node.id, sent.turn, req.prompt) : { turn: nudge.turn, apply: () => {} };
  const turnResp = listNudge.turn;
  // A single-shot node has no next turn of its own, so a nudged stop re-runs the node.
  const rerun = !req.isLoopInline && turnResp !== sent.turn;
  const unknownCost = isUnknownTurnCost(turnResp.estimatedCostUsd, rc.opts.profile?.id);
  const turnPayload = {
    nodeId: node.id,
    ...(req.iteration !== undefined ? { iteration: req.iteration } : {}),
    proposalCount: turnResp.proposals.length,
    ...(turnResp.brokenCalls.length > 0 ? { brokenCallCount: turnResp.brokenCalls.length } : {}),
    stopReason: turnResp.stopReason,
    usageEstimated: unknownCost,
    estimatedCostUsd: unknownCost ? null : (turnResp.estimatedCostUsd ?? 0),
  };
  const turnOpts = {
    actor: "model" as const,
    tokensIn: turnResp.tokensIn,
    tokensOut: turnResp.tokensOut,
    costUsd: unknownCost ? null : (turnResp.estimatedCostUsd ?? 0),
  };
  withLogWriteRetry("model.turn", () => sent.record(turnPayload, turnOpts));
  nudge.apply();
  listNudge.apply();
  if (turnResp.proposals.length === 0 && turnResp.brokenCalls.length === 0) rc.stepEnded = true;
  if (turnResp.proposals.length === 0) noteTextToolCall(rc, node.id, turnResp.text);

  const turnSig = canonicalJson({
    stopReason: turnResp.stopReason,
    proposals: turnResp.proposals,
    finalAnswer: turnResp.finalAnswer ?? null,
    hasSubgraph: Boolean(turnResp.emitSubgraph),
    ...(turnResp.brokenCalls.length > 0 ? { broken: turnResp.brokenCalls.map((b) => [b.name ?? null, b.error]) } : {}),
  });
  const isRepeatNoOp =
    turnResp.proposals.length === 0 &&
    turnResp.brokenCalls.length === 0 &&
    !turnResp.emitSubgraph &&
    turnResp.stopReason !== "completed" &&
    turnSig === rc.lastModelTurnSig;
  if (!isRepeatNoOp) {
    rc.lastModelTurnSig = turnSig;
    markDistinctProgress(rc);
  }

  if (turnResp.finalAnswer !== undefined) {
    stateMap.set("finalAnswer", turnResp.finalAnswer);
  }

  if (turnResp.proposals && turnResp.proposals.length + turnResp.brokenCalls.length > desugared.caps.maxToolsPerTurn) {
    return {
      ok: false,
      earlyOutcome: failRunWithReason(
        rc,
        "cap_exceeded",
        `model proposed ${turnResp.proposals.length + turnResp.brokenCalls.length} tools exceeding maxToolsPerTurn (${desugared.caps.maxToolsPerTurn})`,
        null,
        "max_tools_per_turn",
      ),
    };
  }

  const isCompleted = turnResp.stopReason === "completed";
  const clonedParentFrames = cloneFramesList(frames);
  const postCursor =
    req.isLoopInline && req.getLoopFrameCursor
      ? req.getLoopFrameCursor(isCompleted)
      : rerun
        ? { cursorOnPause: computeTopSavedCursor(node.id, clonedParentFrames), framesOnPause: clonedParentFrames }
        : {
          cursorOnPause: computeTopSavedCursor(defaultNextInGraph, clonedParentFrames),
          framesOnPause: clonedParentFrames,
        };

  if (turnResp.emitSubgraph) {
    const effectiveSubTier =
      graph.tier === "auto" || desugared.tier === "auto"
        ? "auto"
        : (turnResp.emitSubgraph.tier ?? graph.tier);
    const coercedSubManifest: GraphManifestSpec = {
      ...turnResp.emitSubgraph,
      tier: effectiveSubTier,
    };
    let subDesugared: DesugaredGraph;
    try {
      subDesugared = desugarManifest(coercedSubManifest, {
        projectRoot: opts.projectRoot,
        outsideRootPolicy: opts.outsideRootPolicy,
        harnessRoot: opts.harnessRoot,
        verifierHooks: opts.verifierHooks,
        registry: rcRegistry(rc),
        nestingDepth: nestingDepth + 1,
        parentRetryMultiplier: graph.maxRetryProduct,
        pathPrefix: node.pathId,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        earlyOutcome: failRunWithReason(rc, "cap_exceeded", msg, null, "subgraph_cap_exceeded"),
      };
    }

    const narrowing = validateAmendmentConstraints(getPinnedConstraints(db, runId), coercedSubManifest.constraints ?? []);
    if (!narrowing.ok) {
      return { ok: false, earlyOutcome: failRunWithReason(rc, "amendment_rejected", narrowing.reason) };
    }

    const activeReg = rcRegistry(rc);
    const surfCheck = verifyStaticMaxSurface(
      req.maxSurface,
      subDesugared,
      (name) => getTool(activeReg, name)?.mcp !== undefined,
    );
    // With fewerStops each call of the sub-plan is judged when it runs, so going past the declared size is only noted.
    const carryOn = fewerStops(rc) && graph.tier !== "auto";
    if (!surfCheck.ok && !carryOn) {
      if (graph.tier === "auto" || desugared.tier === "auto") {
        return {
          ok: false,
          earlyOutcome: failRunWithReason(rc, "amendment_rejected", surfCheck.reason),
        };
      }
      return {
        ok: false,
        earlyOutcome: saveCursorAndPause(
          rc,
          "awaiting-amendment",
          { nodeId: node.id, reason: surfCheck.reason },
          postCursor.cursorOnPause,
          postCursor.framesOnPause as CursorFrame[],
          null,
          null,
          {
            nodeId: node.id,
            pathPrefix: node.pathId,
            manifest: coercedSubManifest,
            nestingDepth: nestingDepth + 1,
            parentRetryMultiplier: graph.maxRetryProduct,
            remainingProposals: turnResp.proposals,
            stopReasonAfterSubgraph: turnResp.stopReason,
            outerNodeReversibility: node.reversibility,
          },
        ),
      };
    }

    const manifestRef = opts.stateDir ? writeManifest(opts.stateDir, coercedSubManifest) : undefined;
    withLogWriteRetry("subgraph.emitted", () =>
      appendEvent(
        db,
        runId,
        "subgraph.emitted",
        {
          nodeId: node.id,
          subgraphId: subDesugared.id,
          nestingDepth: nestingDepth + 1,
          nodeCount: subDesugared.nodes.size,
          edgeCount: subDesugared.allEdges.length,
          ...(manifestRef ? { manifestRef } : {}),
          ...(surfCheck.ok ? {} : { overSurface: surfCheck.reason }),
        },
        { actor: "kernel" },
      ),
    );
    const subFrame: SubgraphStackFrame = {
      nodeId: node.id,
      pathPrefix: node.pathId,
      manifest: coercedSubManifest,
      nestingDepth: nestingDepth + 1,
      parentRetryMultiplier: graph.maxRetryProduct,
      currentNodeId: subDesugared.entryNodeId,
      frames: [],
      parentCurrentNodeId: postCursor.cursorOnPause,
      parentFrames: cloneFramesList(postCursor.framesOnPause as CursorFrame[]),
      remainingProposals: turnResp.proposals,
      stopReasonAfterSubgraph: turnResp.stopReason,
      outerNodeReversibility: node.reversibility,
    };
    activeSubgraphs.push(subFrame);
    const subExec = await executeGraphInstance(
      subDesugared,
      subDesugared.entryNodeId,
      subFrame.frames,
      false,
      nestingDepth + 1,
    );
    if (subExec.outcome) return { ok: false, earlyOutcome: subExec.outcome };
    activeSubgraphs.pop();
  }

  let runnable = turnResp.proposals;
  if (turnResp.brokenCalls.length > 0) {
    const registry = rcRegistry(rc);
    const allReads = turnResp.proposals.every((p) => {
      const def = getTool(registry, p.tool);
      return def !== undefined && effectClassOf(def) === "read";
    });
    if (!allReads) runnable = [];
    const notRun = "not run: this turn also had malformed tool calls and not every valid call is a read; redo the whole turn";
    let items: ReturnType<typeof appendToolResult> = [];
    withLogWriteRetry("transcript.broken_calls", () =>
      withEventTransaction(db, () => {
        items = [];
        for (const b of turnResp.brokenCalls) items.push(...appendToolResult(rc, b.id, false, brokenResultText(b)));
        if (!allReads) {
          for (const p of turnResp.proposals) if (p.toolCallId) items.push(...appendToolResult(rc, p.toolCallId, false, notRun));
        }
      }),
    );
    noteAppended(rc, items);
    for (const b of turnResp.brokenCalls) {
      rc.consecutiveFailures++;
      pushObservation(observations, { kind: "malformed_tool_args", tool: b.name ?? "unknown", error: b.error });
      warnBeforeFailureStop(rc);
      if (rc.consecutiveFailures >= maxFailuresCap && !secondChance(rc, "repeated_failures", `${rc.consecutiveFailures} malformed tool calls in a row`)) {
        return {
          ok: false,
          earlyOutcome: handleBreakerTrigger(
            rc,
            "repeated_failures",
            "malformed tool proposal arguments",
            { nodeId: node.id, failures: rc.consecutiveFailures },
            preTurnCursor,
            preTurnFrames,
            null,
            runnable,
          ),
        };
      }
    }
  }

  if (runnable && runnable.length > 0) {
    const early = await dispatchBatch(rc, {
      nodeId: node.id,
      proposals: runnable,
      frames: postCursor.framesOnPause as CursorFrame[],
      nextCursorNodeId: postCursor.cursorOnPause,
      stopReasonAfterPending: turnResp.stopReason,
      retryCursorNodeId: preTurnCursor,
      nodeReversibility: node.reversibility,
      retryFrames: preTurnFrames,
      checkMalformed: true,
    });
    if (early) return { ok: false, earlyOutcome: early };
  }

  if (isCompleted) {
    stateMap.set("done", true);
    markInnermostLoopCompleted(frames);
  }

  if (!req.isLoopInline) {
    const nextNodeInGraphObj = defaultNextInGraph ? graph.nodes.get(defaultNextInGraph) : undefined;
    const nextIsModelTurn =
      rerun ||
      (nextNodeInGraphObj !== undefined &&
      (nextNodeInGraphObj.kind === "reason" ||
        nextNodeInGraphObj.kind === "repair" ||
        nextNodeInGraphObj.kind === "loop"));
    if (nextIsModelTurn && postCursor.cursorOnPause !== null) {
      const postBudget = checkBudgetBeforeTurn(
        rc,
        postCursor.cursorOnPause,
        postCursor.framesOnPause as CursorFrame[],
      );
      if (postBudget) return { ok: false, earlyOutcome: postBudget };
    }
  }

  return { ok: true, stopReason: turnResp.stopReason ?? "continue", ...(rerun ? { rerun: true } : {}) };
}
