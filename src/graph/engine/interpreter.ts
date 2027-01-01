import type { SqlDb as Database } from "../../core/sqlite.ts";
import { entropySeed, wallClock } from "../../core/clock.ts";
import { appendEvent } from "../../core/event-log.ts";
import { WorkspaceLeaseConflictError } from "../../core/lease.ts";
import { createCheckpoint } from "../../core/checkpoints.ts";
import { acquireRunProcessLock, releaseRunProcessLock, writeManifest } from "../../core/state-dir.ts";
import { mergeActiveConstraints, type PlanEnvelope } from "../../gateway/gateway.ts";
import { toolFingerprint, type ToolRegistry } from "../../tools/registry.ts";
import {
  collectUsedTools,
  desugarManifest,
  verifyRegistrySnapshotParity,
  type DesugaredGraph,
  type RegistrySnapshot,
} from "../desugar.ts";
import { type GraphManifestSpec, type LoopNode, type LoopStepInput, type NodeExecutionContextInput, type NodeExecutionResult, type NodeStep } from "../nodes.ts";
import {
  createSealedNodeRuntime,
  type ModelTurnKernelOutcome,
  type ModelTurnKernelRequest,
  type SealedNodeRuntime,
} from "../runtime.ts";
import { executeVerifyNode } from "../verifier.ts";
import { cleanupRunBackgroundAtEnd } from "./background-cleanup.ts";
import { attachLspFailureWarnings } from "./edit-diagnostics.ts";

import type { CursorFrame, GraphExecutorOptions, ResolvedExecutorOptions, GraphRunOutcome, PersistedGraphState } from "./types.ts";
import {
  InterruptedError,
  LogUnwritableFailure,
  enterMaintenanceReadOnly,
  getSqliteErrorInfo,
  withLogWriteRetry,
  withLogWriteRetryAsync,
} from "./log-retry.ts";
import { RunContext, bindRc, cloneFramesList, isLoopNodeSpec, markInnermostLoopCompleted, normalizeLegacyDoneFrames, rcRegistry, type ResumeContext } from "./run-context.ts";
import { acquireLeaseForRun } from "./lease-wait.ts";
import { pushObservation } from "./observations.ts";
import * as outcomes from "./outcomes.ts";
import * as guards from "./guards.ts";
import * as dispatch from "./dispatch.ts";
import * as batch from "./batch.ts";
import { isSerialTool } from "./batch-plan.ts";
import * as modelTurn from "./model-turn.ts";

function stepResult(step: NodeStep): NodeExecutionResult {
  if (step.kind === "outcome") return { outcome: step.outcome };
  if (step.kind === "next") return { edgeSelector: step.edge };
  if (step.kind === "rerun") return { rerun: true };
  throw new Error(`node step '${step.kind}' is only valid inside a loop`);
}

export function usedToolsOf(persisted: PersistedGraphState, envelope: PlanEnvelope): Set<string> {
  const c = persisted.cursor;
  return collectUsedTools(
    envelope.allowedTools,
    persisted.manifest,
    c.pendingSubgraph?.manifest,
    (c.subgraphStack ?? []).map((f) => f.manifest),
    c.pendingProposal ? { tool: c.pendingProposal.tool } : null,
    // Queued proposals run after resume too, so their tools must pass the parity check.
    [
      ...(c.pendingProposal?.remainingProposals ?? []),
      ...(c.pendingSubgraph?.remainingProposals ?? []),
      ...(c.subgraphStack ?? []).flatMap((f) => f.remainingProposals ?? []),
    ].map((p) => ({ tool: p.tool })),
  );
}

export function pinAmendedTools(snapshot: RegistrySnapshot, envelope: PlanEnvelope, registry: ToolRegistry): RegistrySnapshot {
  const fps = snapshot.toolFingerprints;
  if (!fps) return snapshot;
  const added: Record<string, string> = {};
  for (const name of envelope.allowedTools) {
    const def = registry.tools.get(name);
    if (def && !Object.hasOwn(fps, name)) added[name] = toolFingerprint(def);
  }
  if (Object.keys(added).length === 0) return snapshot;
  return { ...snapshot, toolFingerprints: Object.freeze({ ...fps, ...added }) };
}

export async function executeFromState(
  db: Database,
  desugared: DesugaredGraph,
  persisted: PersistedGraphState,
  opts: ResolvedExecutorOptions,
  resumeCtx: ResumeContext,
): Promise<GraphRunOutcome> {
  normalizeLegacyDoneFrames(persisted.cursor);
  // Operational: the inactivity watchdog drives liveness only; its timestamps never reach the log.
  const rc = new RunContext(db, desugared, persisted, opts, resumeCtx, usedToolsOf(persisted, persisted.planEnvelope), wallClock());
  const { runId, stateMap, observations, repairCounts, activeSubgraphs, pinnedUsedTools } = rc;
  const needsLeaseUpfront = desugared.maxEffectClass !== "read";

  const markDistinctProgress = bindRc(rc, guards.markDistinctProgress);

  if (opts.stateDir && !resumeCtx.runLockHeld) {
    acquireRunProcessLock(opts.stateDir, runId);
  }

  const releaseActiveLeaseSafe = bindRc(rc, outcomes.releaseActiveLeaseSafe);

  const saveCursorAndPause = bindRc(rc, outcomes.saveCursorAndPause);

  const failRunWithReason = bindRc(rc, outcomes.failRunWithReason);

  const checkWatchdog = bindRc(rc, guards.checkWatchdog);

  const completeRunOrAwaitUnverified = bindRc(rc, outcomes.completeRunOrAwaitUnverified);

  const checkBudgetBeforeTurn = bindRc(rc, guards.checkBudgetBeforeTurn);

  const dispatchSingleTool = bindRc(rc, dispatch.dispatchSingleTool);

  const dispatchBatch = bindRc(rc, batch.dispatchBatch);
  const detachLspWarnings = attachLspFailureWarnings(rc);

  try {
    try {
      if (!rc.activeLease && needsLeaseUpfront && opts.stateDir) {
        const roots = [opts.projectRoot, ...(opts.outsideRootPolicy?.allowedRoots ?? [])];
        try {
          rc.activeLease = (await acquireLeaseForRun(rc, roots, opts.stateDir)).lease;
        } catch (err) {
          if (err instanceof InterruptedError) return outcomes.finishInterrupted(rc, err.message);
          if (err instanceof WorkspaceLeaseConflictError) {
            if (desugared.tier === "auto") {
              return failRunWithReason("execution_error", err.message, null, "lease_conflict");
            }
            return saveCursorAndPause(
              "awaiting-lease",
              {
                reason: err.message,
                holdingRunId: err.holdingRunId,
                holdingPid: err.holdingPid,
                root: err.rootReal,
              },
              persisted.cursor.currentNodeId,
              persisted.cursor.frames,
              persisted.cursor.pendingProposal,
              null,
              persisted.cursor.pendingSubgraph ?? null,
              persisted.cursor.pendingUnverifiedEventIds ?? null,
            );
          }
          throw err;
        }
      }

      if (persisted.cursor.pendingProposal) {
        const pending = persisted.cursor.pendingProposal;
        persisted.cursor.pendingProposal = null;
        const deferredResumeMeta =
          pending.deferred && opts.stateDir && pending.contentSha256
            ? {
                proposalEventId: pending.proposalEventId,
                contentSha256: pending.contentSha256,
                canonicalAbs: pending.canonicalAbs,
              }
            : undefined;
        const activeSubTop = activeSubgraphs.length > 0 ? activeSubgraphs[activeSubgraphs.length - 1] : null;
        const activeFramesForPending = activeSubTop ? activeSubTop.frames : persisted.cursor.frames;
        const activeCursorForPending = activeSubTop ? activeSubTop.currentNodeId : persisted.cursor.currentNodeId;
        const fallbackRev =
          pending.nodeReversibility ??
          (activeSubTop
            ? desugarManifest(activeSubTop.manifest, {
                projectRoot: opts.projectRoot,
                outsideRootPolicy: opts.outsideRootPolicy,
                harnessRoot: opts.harnessRoot,
                verifierHooks: opts.verifierHooks,
                registry: rcRegistry(rc),
                nestingDepth: activeSubTop.nestingDepth,
                parentRetryMultiplier: activeSubTop.parentRetryMultiplier,
                pathPrefix: activeSubTop.pathPrefix,
              }).nodes.get(pending.nodeId)?.reversibility
            : desugared.nodes.get(pending.nodeId)?.reversibility);
        rc.currentCaller = pending.caller;
        let disp: Awaited<ReturnType<typeof dispatchSingleTool>>;
        try {
          disp = await dispatchSingleTool(
            pending.nodeId,
            pending.tool,
            pending.args,
            pending.proposalEventId,
            pending.remainingProposals,
            activeFramesForPending,
            activeCursorForPending,
            pending.stopReasonAfterPending,
            undefined,
            fallbackRev,
            deferredResumeMeta,
            undefined,
            pending.toolCallId,
          );
        } finally {
          rc.currentCaller = undefined;
        }
        if (disp.earlyReturn) return disp.earlyReturn;
        const priorSerialFailed =
          !disp.result.ok && isSerialTool(rcRegistry(rc), pending.tool);
        if (pending.remainingProposals && pending.remainingProposals.length > 0) {
          const early = await dispatchBatch({
            nodeId: pending.nodeId,
            proposals: pending.remainingProposals,
            frames: activeFramesForPending,
            nextCursorNodeId: activeCursorForPending,
            stopReasonAfterPending: pending.stopReasonAfterPending,
            nodeReversibility: fallbackRev,
            priorSerialFailed,
          });
          if (early) return early;
        }
        if (pending.stopReasonAfterPending === "completed") {
          stateMap.set("done", true);
          const pendingGraph = activeSubTop ? activeSubTop.manifest.nodes : persisted.manifest.nodes;
          if (!isLoopNodeSpec(pendingGraph, pending.nodeId)) markInnermostLoopCompleted(activeFramesForPending);
        }
      }

      const executeGraphInstance = async (
        graph: DesugaredGraph,
        startNodeId: string | null,
        frames: CursorFrame[],
        isLoopBody = false,
        nestingDepth = 0,
      ): Promise<{ outcome?: GraphRunOutcome; branchSignal?: string }> => {
        let curId: string | null = startNodeId;

        while (curId !== null) {
          // Capture enclosing loop frame index BEFORE an inner LoopNode pushes its frame
          const enclosingLoopFrameIndex = isLoopBody ? frames.length - 1 : -1;

          const computeTopSavedCursor = (
            nextInThisGraph: string | null,
            targetFrames: CursorFrame[] = frames,
          ): string | null => {
            if (targetFrames.length > 0) {
              if (enclosingLoopFrameIndex >= 0 && enclosingLoopFrameIndex < targetFrames.length) {
                targetFrames[enclosingLoopFrameIndex].bodyNodeId = nextInThisGraph;
              }
              return targetFrames[0].nodeId;
            }
            return nextInThisGraph;
          };

          const wdFrames = cloneFramesList(frames);
          const wdCursor = computeTopSavedCursor(curId, wdFrames);
          const wd = checkWatchdog(wdCursor, wdFrames);
          if (wd) return { outcome: wd };

          const parity = verifyRegistrySnapshotParity(persisted.registrySnapshot, opts.verifierHooks, rcRegistry(rc), [
            ...pinnedUsedTools,
            ...rc.currentEnvelope.allowedTools,
          ]);
          if (!parity.ok) {
            return { outcome: failRunWithReason("registry_invalidated", parity.reason) };
          }

          const node = graph.nodes.get(curId);
          if (!node) {
            return {
              outcome: failRunWithReason(
                "execution_error",
                `node '${curId}' missing in graph`,
                null,
                "invalid_node",
              ),
            };
          }

          // Recorded: captured once into node.entered; SealedNodeRuntime.now()/random() derive from these.
          const nowMs = wallClock();
          const seed = entropySeed();
          withLogWriteRetry("node.entered", () =>
            appendEvent(
              db,
              runId,
              "node.entered",
              {
                nodeId: node.id,
                pathId: node.pathId,
                kind: node.kind,
                nowMs,
                seed,
              },
              { actor: "kernel" },
            ),
          );

          const defaultNextInGraph = (graph.edgesByFrom.get(node.id) ?? [])[0]?.to ?? null;

          const executeModelTurn = (req: ModelTurnKernelRequest, nodeRt: SealedNodeRuntime): Promise<ModelTurnKernelOutcome> =>
            modelTurn.executeModelTurn(
              rc,
              { graph, node, frames, enclosingLoopFrameIndex, nestingDepth, defaultNextInGraph, computeTopSavedCursor, executeGraphInstance },
              req,
              nodeRt,
            );

          const rt = createSealedNodeRuntime({
            runId,
            nodeId: node.id,
            profile: graph.profile,
            tier: graph.tier,
            mode: opts.mode,
            projectRoot: opts.projectRoot,
            registryVersion: rcRegistry(rc).version,
            nowMs,
            seed,
            stateMap,
            getConstraints: () => mergeActiveConstraints(dispatch.declaredConstraints(rc), db, runId),
            dispatchTool: async (tool, frozenArgs) => {
              const retryFrames = cloneFramesList(frames);
              const retryCursor = computeTopSavedCursor(node.id, retryFrames);
              const nextFrames = cloneFramesList(frames);
              const nextCursor = computeTopSavedCursor(defaultNextInGraph, nextFrames);
              const d = await dispatchSingleTool(
                node.id,
                tool,
                frozenArgs,
                undefined,
                undefined,
                nextFrames,
                nextCursor,
                undefined,
                retryCursor,
                node.reversibility,
                undefined,
                retryFrames,
              );
              return d.result;
            },
            dispatchModelTurn: executeModelTurn,
            dispatchVerify: async (spec) => {
              const vOut = await withLogWriteRetryAsync("executeVerifyNode", () =>
                executeVerifyNode({
                  db,
                  runId,
                  nodeId: node.id,
                  spec,
                  projectRoot: opts.projectRoot,
                  allowedRoots: opts.outsideRootPolicy?.allowedRoots,
                  allowOutsideReads: opts.outsideRootPolicy?.allowReads,
                  alwaysAllow: opts.alwaysAllow,
                  registry: rcRegistry(rc),
                  stateDir: opts.stateDir,
                  harnessRoot: opts.harnessRoot,
                  verifierHooks: opts.verifierHooks,
                }),
              );
              pushObservation(observations, { verifier: node.id, passed: vOut.passed, reason: vOut.reason });
              markDistinctProgress();
              return vOut;
            },
            dispatchCheckpoint: async (label, paths, reversible) => {
              const ckpt = withLogWriteRetry("createCheckpoint", () =>
                createCheckpoint(db, runId, {
                  label,
                  registry: rcRegistry(rc),
                  projectRoot: opts.projectRoot,
                  allowedRoots: opts.outsideRootPolicy?.allowedRoots,
                  paths: paths ? [...paths] : undefined,
                  reversible: reversible ?? true,
                  stateDir: opts.stateDir,
                  harnessRoot: opts.harnessRoot,
                }),
              );
              markDistinctProgress();
              rc.stepEnded = true;
              return { checkpointId: ckpt.checkpointId, eventId: ckpt.seq, worldFingerprint: ckpt.worldFingerprint };
            },
            dispatchAsk: async (question, nextCursor) => {
              if (desugared.tier === "auto") {
                return {
                  earlyOutcome: failRunWithReason(
                    "ask_timeout",
                    `AskNode '${node.id}' encountered in unattended automation`,
                  ),
                };
              }
              const askFrames = cloneFramesList(frames);
              const computedCursor = computeTopSavedCursor(defaultNextInGraph, askFrames);
              const targetCursor = nextCursor !== undefined ? nextCursor : computedCursor;
              return {
                earlyOutcome: saveCursorAndPause(
                  "awaiting-ask",
                  { nodeId: node.id, question },
                  targetCursor,
                  askFrames,
                  null,
                ),
              };
            },
            dispatchStop: async (disposition, summary) => {
              if (disposition === "abstain") {
                return { earlyOutcome: failRunWithReason("abstain", summary ?? "stopped with abstain") };
              }
              if (disposition === "failed") {
                return {
                  earlyOutcome: failRunWithReason(
                    "execution_error",
                    summary ?? "stopped with failed",
                    null,
                    "stop_failed",
                  ),
                };
              }
              return {
                earlyOutcome: completeRunOrAwaitUnverified(
                  node.id,
                  summary ?? String(stateMap.get("finalAnswer") ?? "completed"),
                  frames,
                ),
              };
            },
          });

          let execInput: NodeExecutionContextInput = {
            nextCursorNodeId: computeTopSavedCursor(defaultNextInGraph, cloneFramesList(frames)),
          };

          let driveLoop: (() => Promise<NodeExecutionResult>) | null = null;
          if (node.kind === "loop") {
            const maxIter = node.spec.maxIterations ?? desugared.caps.maxLoopIterations;
            const savedIdx = frames.findLastIndex(
              (f) => f.kind === "loop" && (f.pathId !== undefined ? f.pathId === node.pathId : f.nodeId === node.id),
            );
            let loopStartIter = 0;
            let loopResumedBodyNodeId: string | null | undefined = undefined;
            let loopCompleted = false;
            if (savedIdx >= 0) {
              loopStartIter = frames[savedIdx].iteration;
              loopResumedBodyNodeId = frames[savedIdx].bodyNodeId;
              loopCompleted = frames[savedIdx].completed === true;
              frames.splice(savedIdx, 1);
            }
            const frameId = `${node.id}-${frames.length}`;
            let activeLoopFrame: CursorFrame | null = null;

            const buildInlineLoopPauseCursor = (
              iter: number,
              isCompleted: boolean,
              nextIterOnPause: number,
            ): { cursorOnPause: string | null; framesOnPause: CursorFrame[] } => {
              if (isCompleted) {
                const poppedFrames = frames.slice(0, -1).map((f) => ({ ...f }));
                if (poppedFrames.length > 0) {
                  poppedFrames[poppedFrames.length - 1].bodyNodeId = defaultNextInGraph;
                  return { cursorOnPause: poppedFrames[0].nodeId, framesOnPause: poppedFrames };
                }
                return { cursorOnPause: defaultNextInGraph, framesOnPause: [] };
              }
              const cloned = frames.map((f) => ({ ...f }));
              if (enclosingLoopFrameIndex >= 0 && enclosingLoopFrameIndex < cloned.length - 1) {
                cloned[enclosingLoopFrameIndex].bodyNodeId = node.id;
              }
              if (cloned.length > 0) {
                cloned[cloned.length - 1].iteration = nextIterOnPause;
              }
              return {
                cursorOnPause: cloned[0]?.nodeId ?? node.id,
                framesOnPause: cloned,
              };
            };

            const enterLoopIteration = (iter: number, frameMaxIter: number | undefined): void => {
              if (enclosingLoopFrameIndex >= 0 && enclosingLoopFrameIndex < frames.length) {
                frames[enclosingLoopFrameIndex].bodyNodeId = node.id;
              }
              const doneFlag = loopCompleted ? true : stateMap.get("done") === true ? false : undefined;
              activeLoopFrame = {
                frameId,
                nodeId: node.id,
                pathId: node.pathId,
                kind: "loop",
                iteration: iter,
                ...(frameMaxIter !== undefined ? { maxIterations: frameMaxIter } : {}),
                repairRound: 0,
                ...(doneFlag !== undefined ? { completed: doneFlag } : {}),
              };
              frames.push(activeLoopFrame);
            };
            const exitLoopIteration = (): void => {
              if (activeLoopFrame && frames[frames.length - 1] === activeLoopFrame) {
                if (activeLoopFrame.completed === true) loopCompleted = true;
                frames.pop();
              }
              activeLoopFrame = null;
            };
            const loopNode = node.instance as LoopNode;
            const hasBody = Boolean(node.desugaredBody);
            driveLoop = async (): Promise<NodeExecutionResult> => {
              let iter = loopStartIter;
              let resumed = loopResumedBodyNodeId;
              const loopStep = (phase: LoopStepInput["phase"], extra: Partial<LoopStepInput> = {}) =>
                loopNode.step(
                  {
                    ...execInput,
                    phase,
                    iteration: iter,
                    ...(maxIter !== undefined ? { maxIterations: maxIter } : {}),
                    completed: loopCompleted,
                    resumedBodyNodeId: resumed,
                    hasBody,
                    ...extra,
                  },
                  rt,
                );
              while (true) {
                const begin = await loopStep("begin");
                if (begin.kind === "loopExit") break;
                enterLoopIteration(iter, maxIter);
                let bodyPauseCursor: { cursorOnPause: string | null; framesOnPause: CursorFrame[] } | null = null;
                if (begin.kind === "enterBody") {
                  const startBodyNode = resumed;
                  resumed = undefined;
                  if (startBodyNode !== null) {
                    const bodyStart = startBodyNode ?? node.desugaredBody!.entryNodeId;
                    if (bodyStart !== null) {
                      const bodyRes = await executeGraphInstance(node.desugaredBody!, bodyStart, frames, true, nestingDepth);
                      if (bodyRes.outcome) return { outcome: bodyRes.outcome };
                    }
                  }
                  bodyPauseCursor = buildInlineLoopPauseCursor(iter + 1, false, iter + 1);
                } else {
                  const turnIter = iter;
                  const turn = await loopStep("turn", {
                    getLoopFrameCursor: (completed) => buildInlineLoopPauseCursor(turnIter, completed, turnIter + 1),
                  });
                  if (turn.kind === "outcome") return { outcome: turn.outcome };
                  if (turn.kind === "loopExit") {
                    exitLoopIteration();
                    break;
                  }
                  if (turn.kind === "loopIterate" && !turn.willTerminate) {
                    const nextIter = iter + 1;
                    const { cursorOnPause, framesOnPause } = buildInlineLoopPauseCursor(nextIter, false, nextIter);
                    const contOutcome = checkBudgetBeforeTurn(cursorOnPause, framesOnPause);
                    if (contOutcome !== null && contOutcome !== undefined) return { outcome: contOutcome };
                  }
                }
                exitLoopIteration();
                iter++;
                const after = await loopStep("after");
                if (after.kind === "loopExit") break;
                if (bodyPauseCursor !== null && (maxIter === undefined || iter < maxIter)) {
                  const bodyBudgetOutcome = checkBudgetBeforeTurn(bodyPauseCursor.cursorOnPause, bodyPauseCursor.framesOnPause);
                  if (bodyBudgetOutcome !== null && bodyBudgetOutcome !== undefined) return { outcome: bodyBudgetOutcome };
                }
              }
              const finish = await loopStep("finish");
              if (finish.kind === "loopExhausted") {
                return {
                  outcome: failRunWithReason(
                    "cap_exceeded",
                    `LoopNode '${node.id}' exhausted maxIterations (${finish.maxIterations}) without meeting terminationCondition`,
                    null,
                    "max_iterations_exceeded",
                  ),
                };
              }
              return { output: { iterations: iter, completed: true } };
            };
          }

          let execRes: NodeExecutionResult;
          try {
            execRes = driveLoop ? await driveLoop() : stepResult(await node.instance.step(execInput, rt));
          } catch (err) {
            if (err instanceof InterruptedError) {
              return { outcome: outcomes.finishInterrupted(rc, err instanceof Error ? err.message : String(err)) };
            }
            if (err instanceof LogUnwritableFailure || getSqliteErrorInfo(err).isStorage) {
              throw err;
            }
            const msg = err instanceof Error ? err.message : String(err);
            return {
              outcome: failRunWithReason("execution_error", msg, null, "node_execution_error"),
            };
          }

          if (execRes.outcome !== undefined) {
            return { outcome: execRes.outcome as GraphRunOutcome };
          }
          if (execRes.rerun) continue;
          if (node.kind === "condition") {
            markDistinctProgress();
          }

          const edgeSelector = execRes.edgeSelector ?? "always";
          const outgoing = graph.edgesByFrom.get(node.id) ?? [];
          if (outgoing.length === 0) {
            curId = null;
            break;
          }

          let matchedEdge = outgoing.find((e) => (e.when ?? "always") === edgeSelector);
          if (!matchedEdge && edgeSelector !== "always") {
            matchedEdge = outgoing.find((e) => (e.when ?? "always") === "always");
          }

          if (!matchedEdge) {
            if (node.kind === "verify" && edgeSelector === "fail") {
              return {
                outcome: failRunWithReason(
                  "execution_error",
                  String(stateMap.get("lastVerifierReason") ?? "verifier failed with no repair edge"),
                  null,
                  "verifier_failed",
                ),
              };
            }
            curId = null;
            break;
          }

          if (matchedEdge.isRepairEdge) {
            const edgeKey = `${matchedEdge.from}->${matchedEdge.to}`;
            const usedRounds = repairCounts.get(edgeKey) ?? 0;
            const maxRounds = matchedEdge.maxRepairRounds ?? desugared.caps.maxRepairRounds;
            if (usedRounds >= maxRounds) {
              return {
                outcome: failRunWithReason(
                  "cap_exceeded",
                  `repair edge (${edgeKey}) exhausted maxRepairRounds (${maxRounds})`,
                  null,
                  "repair_exhausted",
                ),
              };
            }
            repairCounts.set(edgeKey, usedRounds + 1);
          }

          curId = matchedEdge.to;
        }

        return {};
      };

      if (persisted.cursor.pendingSubgraph) {
        const subInfo = persisted.cursor.pendingSubgraph;
        persisted.cursor.pendingSubgraph = null;
        const enclosingSub = activeSubgraphs.length > 0 ? activeSubgraphs[activeSubgraphs.length - 1] : null;
        const enclosingDesugared = enclosingSub
          ? desugarManifest(enclosingSub.manifest, {
              projectRoot: opts.projectRoot,
              outsideRootPolicy: opts.outsideRootPolicy,
              harnessRoot: opts.harnessRoot,
              verifierHooks: opts.verifierHooks,
              registry: rcRegistry(rc),
              nestingDepth: enclosingSub.nestingDepth,
              parentRetryMultiplier: enclosingSub.parentRetryMultiplier,
              pathPrefix: enclosingSub.pathPrefix,
            })
          : desugared;
        const subDepth = subInfo.nestingDepth ?? (enclosingSub ? enclosingSub.nestingDepth + 1 : 1);
        const effectiveSubTier =
          enclosingDesugared.tier === "auto" || desugared.tier === "auto"
            ? "auto"
            : (subInfo.manifest.tier ?? enclosingDesugared.tier);
        const coercedSubManifest: GraphManifestSpec = {
          ...subInfo.manifest,
          tier: effectiveSubTier,
        };
        const subPathPrefix =
          subInfo.pathPrefix ?? (enclosingSub ? `${enclosingSub.pathPrefix}/${subInfo.nodeId}` : subInfo.nodeId);
        const subParentRetry = subInfo.parentRetryMultiplier ?? enclosingDesugared.maxRetryProduct;
        const subDesugared = desugarManifest(coercedSubManifest, {
          projectRoot: opts.projectRoot,
          outsideRootPolicy: opts.outsideRootPolicy,
          harnessRoot: opts.harnessRoot,
          verifierHooks: opts.verifierHooks,
          registry: rcRegistry(rc),
          nestingDepth: subDepth,
          parentRetryMultiplier: subParentRetry,
          pathPrefix: subPathPrefix,
        });
        const manifestRef = opts.stateDir ? writeManifest(opts.stateDir, coercedSubManifest) : undefined;
        withLogWriteRetry("subgraph.emitted.resume", () =>
          appendEvent(
            db,
            runId,
            "subgraph.emitted",
            {
              nodeId: subInfo.nodeId,
              subgraphId: subDesugared.id,
              nestingDepth: subDepth,
              nodeCount: subDesugared.nodes.size,
              edgeCount: subDesugared.allEdges.length,
              ...(manifestRef ? { manifestRef } : {}),
            },
            { actor: "kernel" },
          ),
        );
        const parentCurrentNodeId = enclosingSub ? enclosingSub.currentNodeId : persisted.cursor.currentNodeId;
        const parentFrames = cloneFramesList(enclosingSub ? enclosingSub.frames : persisted.cursor.frames);
        activeSubgraphs.push({
          nodeId: subInfo.nodeId,
          pathPrefix: subPathPrefix,
          manifest: coercedSubManifest,
          nestingDepth: subDepth,
          parentRetryMultiplier: subParentRetry,
          currentNodeId: subDesugared.entryNodeId,
          frames: [],
          parentCurrentNodeId,
          parentFrames,
          remainingProposals: subInfo.remainingProposals,
          stopReasonAfterSubgraph: subInfo.stopReasonAfterSubgraph,
          outerNodeReversibility:
            subInfo.outerNodeReversibility ?? enclosingDesugared.nodes.get(subInfo.nodeId)?.reversibility,
        });
      }

      while (activeSubgraphs.length > 0) {
        const activeSub = activeSubgraphs[activeSubgraphs.length - 1];
        const subDesugared = desugarManifest(activeSub.manifest, {
          projectRoot: opts.projectRoot,
          outsideRootPolicy: opts.outsideRootPolicy,
          harnessRoot: opts.harnessRoot,
          verifierHooks: opts.verifierHooks,
          registry: rcRegistry(rc),
          nestingDepth: activeSub.nestingDepth,
          parentRetryMultiplier: activeSub.parentRetryMultiplier,
          pathPrefix: activeSub.pathPrefix,
        });
        if (activeSub.currentNodeId !== null) {
          const subRes = await executeGraphInstance(
            subDesugared,
            activeSub.currentNodeId,
            activeSub.frames,
            false,
            activeSub.nestingDepth,
          );
          if (subRes.outcome) return subRes.outcome;
        }
        const finishedSub = activeSubgraphs.pop()!;
        rc.singleUseAmendmentApproved = false;
        rc.singleUseApprovalId = undefined;
        const enclosingSub = activeSubgraphs.length > 0 ? activeSubgraphs[activeSubgraphs.length - 1] : null;
        if (enclosingSub) {
          enclosingSub.currentNodeId = finishedSub.parentCurrentNodeId;
          enclosingSub.frames = cloneFramesList(finishedSub.parentFrames);
        } else {
          persisted.cursor.currentNodeId = finishedSub.parentCurrentNodeId;
          persisted.cursor.frames = cloneFramesList(finishedSub.parentFrames);
        }

        if (finishedSub.remainingProposals && finishedSub.remainingProposals.length > 0) {
          const targetFrames = enclosingSub ? enclosingSub.frames : persisted.cursor.frames;
          const targetCursor = enclosingSub ? enclosingSub.currentNodeId : persisted.cursor.currentNodeId;
          const early = await dispatchBatch({
            nodeId: finishedSub.nodeId,
            proposals: finishedSub.remainingProposals,
            frames: targetFrames,
            nextCursorNodeId: targetCursor,
            stopReasonAfterPending: finishedSub.stopReasonAfterSubgraph,
            nodeReversibility: finishedSub.outerNodeReversibility ?? desugared.nodes.get(finishedSub.nodeId)?.reversibility,
          });
          if (early) return early;
        }
        if (finishedSub.stopReasonAfterSubgraph === "completed") {
          stateMap.set("done", true);
          const parentGraph = enclosingSub ? enclosingSub.manifest.nodes : persisted.manifest.nodes;
          if (!isLoopNodeSpec(parentGraph, finishedSub.nodeId)) {
            markInnermostLoopCompleted(enclosingSub ? enclosingSub.frames : persisted.cursor.frames);
          }
        }
      }

      if (persisted.cursor.currentNodeId !== null) {
        const topRes = await executeGraphInstance(
          desugared,
          persisted.cursor.currentNodeId,
          persisted.cursor.frames,
        );
        if (topRes.outcome) return topRes.outcome;
      }

      return completeRunOrAwaitUnverified(
        null,
        String(stateMap.get("finalAnswer") ?? "completed"),
        persisted.cursor.frames,
      );
    } catch (err) {
      if (err instanceof LogUnwritableFailure || getSqliteErrorInfo(err).isStorage) {
        return enterMaintenanceReadOnly(
          db,
          runId,
          Object.fromEntries(stateMap.entries()),
          err instanceof Error ? err.message : String(err),
          releaseActiveLeaseSafe,
        );
      }
      throw err;
    }
  } finally {
    detachLspWarnings();
    releaseActiveLeaseSafe();
    await cleanupRunBackgroundAtEnd(db, runId);
    if (opts.stateDir) {
      releaseRunProcessLock(opts.stateDir, runId);
    }
  }
}
