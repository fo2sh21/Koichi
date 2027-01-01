import type { SqlDb as Database } from "../../core/sqlite.ts";
import { entropyHex, wallClock } from "../../core/clock.ts";
import { appendEvent, finishRun, readRun, recordBudgetReset, setRunStatus, withEventTransaction } from "../../core/event-log.ts";
import { projectedTranscript } from "../../core/projections.ts";
import { ingestTranscriptItems, seedItemsFromV1 } from "../../core/transcript.ts";
import {
  releaseWorkspaceLease,
  verifyPauseSnapshotOnResume,
  WorkspaceLeaseConflictError,
  type AcquiredWorkspaceLease,
} from "../../core/lease.ts";
import { acquireRunProcessLock, defaultStateDir, readManifest, releaseRunProcessLock, writeManifest } from "../../core/state-dir.ts";
import { getPinnedConstraints } from "../../gateway/gateway.ts";
import { ALLOW_ALL_AUTO, recordAlwaysAllowGrant, runAlwaysAllow } from "../../gateway/grants.ts";
import { ensurePlanDir } from "../../gateway/plan-carve.ts";
import { EFFECT_CLASS_RANK, type EffectClass } from "../../tools/contracts.ts";
import type { McpSet } from "../../mcp/types.ts";
import { activeRegistry } from "../../tools/toolsets.ts";
import { getTool, type ToolRegistry } from "../../tools/registry.ts";
import { shownMcpDefHash } from "./mcp-gate.ts";
import { withEntryRegistry } from "./entry-registry.ts";
import { captureRegistrySnapshot, desugarManifest, verifyRegistrySnapshotParity } from "../desugar.ts";
import { DESUGAR_VERSION } from "../desugar-version.ts";
import { commitPlanApprovalFromPause, validateAmendmentConstraints } from "../gate.ts";
import { type GraphManifestSpec } from "../nodes.ts";

import type { GraphRunOutcome, PersistedGraphState, ResumeGraphOptions } from "./types.ts";
import {
  LogUnwritableFailure,
  enterMaintenanceReadOnly,
  getSqliteErrorInfo,
  safeReadRun,
  withLogWriteRetry,
  InterruptedError,
} from "./log-retry.ts";
import { executeFromState, pinAmendedTools, usedToolsOf } from "./interpreter.ts";
import { denyPendingAsk, grantForResume, resumeGrantContext, validateResumeGrantOptions } from "./resume-grants.ts";
import { boundObservations } from "./observations.ts";
import { filesChangedNote, resumesWithoutAck } from "./resume-unasked.ts";
import { fewerStopsOn } from "./fewer-stops.ts";
import { acquireLease } from "./lease-wait.ts";

function isStaleMcpGrant(
  db: Database,
  runId: string,
  pending: { tool: string; outsideItem?: unknown },
  opts: { registry: ToolRegistry; mcp?: McpSet; humanApprovalId?: string },
  activeToolsets: readonly string[],
): boolean {
  if (pending.outsideItem) return false;
  const def = getTool(activeRegistry(opts.registry, activeToolsets), pending.tool);
  const info = opts.mcp?.toolState(pending.tool);
  if (!def?.mcp && !info) return false;
  const liveDefHash = info?.state.defHash ?? def?.mcp?.defHash;
  if (!liveDefHash) return true;
  if (info && info.state.status !== "on") return true;
  const shownHash = shownMcpDefHash(db, runId, pending.tool, opts.humanApprovalId);
  return shownHash === undefined || shownHash !== liveDefHash;
}

export function readPersistedState(blob: PersistedGraphState): PersistedGraphState {
  const v = (blob as { v?: unknown }).v;
  if (v === undefined) return { ...blob, v: 1 };
  if (v !== 1 && v !== 2) throw new Error(`persisted graph state v${String(v)} is newer than this code (v2): refuse, upgrade the code`);
  return blob;
}

// A v1 state was paused before the transcript existed; seed it once, or the model resumes with no history.
function seedV1Transcript(db: Database, persisted: PersistedGraphState): PersistedGraphState {
  if (persisted.v !== 1) return persisted;
  if (projectedTranscript(db, persisted.runId).length === 0) {
    withLogWriteRetry("transcript.seeded", () =>
      withEventTransaction(db, () => {
        const items = seedItemsFromV1(persisted.manifest, persisted.cursor.observations);
        const stored = ingestTranscriptItems(
          db,
          items.map((item) => ({ source: item.kind === "user_text" ? ("user" as const) : ("harness" as const), item })),
        );
        appendEvent(db, persisted.runId, "transcript.seeded", { items: stored.meta, fromStateVersion: 1 }, { actor: "kernel" });
      }),
    );
  }
  return { ...persisted, v: 2 };
}

export function findLatestPlanStateRef(db: Database, runId: string): string | null {
  const events = readRun(db, runId);
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].kind === "plan.state" && events[i].actor === "kernel") {
      try {
        const p = JSON.parse(events[i].payload) as { planRef?: string };
        if (typeof p.planRef === "string") return p.planRef;
      } catch {}
    }
  }
  return null;
}

export async function resumeGraph(
  db: Database,
  runId: string,
  optsIn: ResumeGraphOptions,
): Promise<GraphRunOutcome> {
  const opts = withEntryRegistry({ ...optsIn, stateDir: optsIn.stateDir ?? defaultStateDir() });
  const programField = opts.program !== undefined ? { program: opts.program } : {};
  const row = db.query("SELECT status, tier FROM runs WHERE id = ?").get(runId) as { status: string; tier: string } | null;
  if (!row) throw new Error(`run not found: ${runId}`);
  if (row.status !== "paused") {
    throw new Error(`cannot resume run ${runId}: status is '${row.status}' (expected 'paused')`);
  }
  const registryVersion = opts.registry.version;
  if (opts.alwaysAllow === true && row.tier === "auto") throw new Error(ALLOW_ALL_AUTO);
  if (opts.alwaysAllow === true && !runAlwaysAllow(db, runId, registryVersion)) {
    withLogWriteRetry("recordAlwaysAllowGrant", () => recordAlwaysAllowGrant(db, runId, registryVersion));
  }
  validateResumeGrantOptions(opts);
  if (opts.mode === "plan" && opts.stateDir) ensurePlanDir(opts.stateDir, runId);

  const planRef = findLatestPlanStateRef(db, runId);
  if (!planRef) {
    throw new Error(`cannot resume run ${runId}: missing plan.state manifest reference`);
  }
  let persisted = readPersistedState(readManifest<PersistedGraphState>(opts.stateDir, planRef));
  const activeToolsets = persisted.activeToolsets ?? [];

  let heldLease: AcquiredWorkspaceLease | null = null;
  let leaseHandedOff = false;
  let runLockTaken = false;

  try {
    const parity = verifyRegistrySnapshotParity(
      persisted.registrySnapshot,
      opts.verifierHooks,
      activeRegistry(opts.registry, activeToolsets),
      usedToolsOf(persisted, persisted.planEnvelope),
    );
    if (!parity.ok && parity.changed) {
      // No run.paused here: the original pause must stay the one resume handles after the ack.
      const previous = persisted.registrySnapshot;
      const fresh = captureRegistrySnapshot(opts.verifierHooks, activeRegistry(opts.registry, activeToolsets));
      if (!opts.ackRegistryChange && !resumesWithoutAck(opts, persisted)) {
        withLogWriteRetry("plan.registry_changed", () =>
          appendEvent(
            db,
            runId,
            "plan.registry_changed",
            { changed: parity.changed, pinnedSnapshotHash: previous.snapshotHash, liveRegistryVersion: fresh.registryVersion },
            { actor: "kernel" },
          ),
        );
        return {
          runId,
          status: "paused",
          terminal: false,
          pauseReason: "registry-changed",
          registryChanged: [...parity.changed],
          state: Object.fromEntries(persisted.cursor.stateEntries),
          events: safeReadRun(db, runId),
        };
      }
      persisted = { ...persisted, registrySnapshot: fresh };
      if (opts.stateDir) {
        const repinnedRef = writeManifest(opts.stateDir, persisted);
        withLogWriteRetry("plan.registry_repinned", () =>
          appendEvent(
            db,
            runId,
            "plan.registry_repinned",
            {
              changed: parity.changed,
              ackedBy: opts.ackRegistryChange ? "user" : "kernel",
              previousRegistryVersion: previous.registryVersion ?? null,
              registryVersion: fresh.registryVersion,
            },
            { actor: "kernel" },
          ),
        );
        withLogWriteRetry("plan.state.repin", () =>
          appendEvent(db, runId, "plan.state", { planRef: repinnedRef }, { actor: "kernel" }),
        );
      }
    } else if (!parity.ok) {
      withLogWriteRetry("finishRun.registry_invalidated", () =>
        finishRun(db, runId, "run.failed", { reason: "registry_invalidated", detail: parity.reason }, "failed", {
          actor: "kernel",
        }),
      );
      return {
        runId,
        status: "failed",
        terminal: true,
        reason: "registry_invalidated",
        state: Object.fromEntries(persisted.cursor.stateEntries),
        events: safeReadRun(db, runId),
      };
    }

    const pinnedDesugarVersion = persisted.desugarVersion ?? 1;
    if (pinnedDesugarVersion !== DESUGAR_VERSION) {
      withLogWriteRetry("finishRun.desugar_changed", () =>
        finishRun(
          db,
          runId,
          "run.failed",
          {
            reason: "desugar_changed",
            detail: `run was expanded by desugar v${pinnedDesugarVersion}, this code is v${DESUGAR_VERSION}; restart the task`,
          },
          "failed",
          {
            actor: "kernel",
          },
        ),
      );
      return {
        runId,
        status: "failed",
        terminal: true,
        reason: "desugar_changed",
        state: Object.fromEntries(persisted.cursor.stateEntries),
        events: safeReadRun(db, runId),
      };
    }

    // Must follow the parity check: desugar throws on a removed tool.
    const desugared = desugarManifest(persisted.manifest, {
      projectRoot: opts.projectRoot,
      outsideRootPolicy: opts.outsideRootPolicy,
      harnessRoot: opts.harnessRoot,
      verifierHooks: opts.verifierHooks,
      registry: activeRegistry(opts.registry, activeToolsets),
    });

    const rootsToLock = [opts.projectRoot, ...(opts.outsideRootPolicy?.allowedRoots ?? [])];
    if (opts.stateDir) {
      try {
        const got = await acquireLease({
          db,
          runId,
          roots: rootsToLock,
          stateDir: opts.stateDir,
          wait: fewerStopsOn(opts, desugared.tier),
          ...(opts.leaseRetryGapsMs ? { gapsMs: opts.leaseRetryGapsMs } : {}),
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
        heldLease = got.lease;
      } catch (err) {
        // The run is still paused, so stopping the wait leaves it as it was.
        if (err instanceof InterruptedError) {
          return {
            runId,
            status: "paused",
            terminal: false,
            pauseReason: "awaiting-lease",
            state: Object.fromEntries(persisted.cursor.stateEntries),
            events: safeReadRun(db, runId),
          };
        }
        if (err instanceof WorkspaceLeaseConflictError) {
          if (desugared.tier === "auto") {
            withLogWriteRetry("finishRun.lease_conflict", () =>
              finishRun(
                db,
                runId,
                "run.failed",
                { reason: "execution_error", subReason: "lease_conflict", detail: err.message },
                "failed",
                { actor: "kernel" },
              ),
            );
            return {
              runId,
              status: "failed",
              terminal: true,
              reason: "execution_error",
              subReason: "lease_conflict",
              state: Object.fromEntries(persisted.cursor.stateEntries),
              events: safeReadRun(db, runId),
            };
          }
          try {
            withLogWriteRetry("loop.warn.awaiting_lease", () =>
              appendEvent(
                db,
                runId,
                "loop.warn",
                {
                  reason: "awaiting-lease",
                  holdingRunId: err.holdingRunId,
                  holdingPid: err.holdingPid,
                  root: err.rootReal,
                },
                { actor: "kernel" },
              ),
            );
          } catch {}
          return {
            runId,
            status: "paused",
            terminal: false,
            pauseReason: "awaiting-lease",
            state: Object.fromEntries(persisted.cursor.stateEntries),
            events: safeReadRun(db, runId),
          };
        }
        throw err;
      }
    }

    const driftRes = withLogWriteRetry("verifyPauseSnapshotOnResume", () =>
      verifyPauseSnapshotOnResume(db, runId, opts.stateDir, {
        ackDrift: opts.ackDrift,
        kernelAck: resumesWithoutAck(opts, persisted),
        harnessRoot: opts.harnessRoot,
      }),
    );
    if (!driftRes.ok) {
      return {
        runId,
        status: "paused",
        terminal: false,
        pauseReason: "awaiting-ask",
        driftDetected: true,
        state: Object.fromEntries(persisted.cursor.stateEntries),
        events: safeReadRun(db, runId),
      };
    }

    const resumeNotes = driftRes.changedPaths ? [filesChangedNote(driftRes.changedPaths, opts.projectRoot)] : [];

    const events = safeReadRun(db, runId);
    if (opts.humanApprovalId) {
      for (const e of events) {
        if (e.kind === "tool.approved" || e.kind === "ask.resolved" || e.kind === "plan.amendment_approved") {
          try {
            const p = JSON.parse(e.payload) as { humanApprovalId?: string };
            if (p.humanApprovalId === opts.humanApprovalId) {
              throw new Error(`humanApprovalId '${opts.humanApprovalId}' has already been used in run ${runId}`);
            }
          } catch (err) {
            if (err instanceof Error && err.message.includes("already been used")) throw err;
          }
        }
      }
    }

    let lastPauseReason = "unknown";
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].kind === "run.paused") {
        try {
          const p = JSON.parse(events[i].payload) as { reason?: string };
          if (typeof p.reason === "string") {
            lastPauseReason = p.reason;
            break;
          }
        } catch {}
      }
    }

    let effectiveApprovalId = opts.humanApprovalId;
    let amendmentApproved = false;
    let askAnswer: unknown;
    const denyNote = opts.denyAsk && opts.denyHuman && opts.denyReason ? opts.denyReason : undefined;

    if (lastPauseReason === "awaiting-plan-approval") {
      if (!opts.approvePlan) {
        throw new Error(`run ${runId} is paused at awaiting-plan-approval: pass approvePlan=true to resume`);
      }
      const commitRes = withLogWriteRetry("commitPlanApprovalFromPause", () =>
        commitPlanApprovalFromPause(db, runId, persisted.registrySnapshot, opts.verifierHooks, activeRegistry(opts.registry, activeToolsets), usedToolsOf(persisted, persisted.planEnvelope)),
      );
      if (!commitRes.ok) {
        return {
          runId,
          status: "failed",
          terminal: true,
          reason: commitRes.reason,
          state: Object.fromEntries(persisted.cursor.stateEntries),
          events: safeReadRun(db, runId),
        };
      }
    } else if (lastPauseReason === "awaiting-amendment" && !opts.approveAmendment && opts.denyAsk && desugared.tier !== "auto" && persisted.cursor.pendingProposal !== null) {
      const pending = persisted.cursor.pendingProposal;
      withLogWriteRetry("grant.denied", () =>
        denyPendingAsk(db, runId, pending, resumeGrantContext(db, runId, opts, persisted.planEnvelope, persisted.activeToolsets), opts.denyReason, opts.denyHuman, opts.program),
      );
    } else if (lastPauseReason === "awaiting-amendment") {
      if (!opts.approveAmendment) {
        if (desugared.tier === "auto") {
          withLogWriteRetry("finishRun.amendment_rejected", () =>
            finishRun(db, runId, "run.failed", { reason: "amendment_rejected" }, "failed", { actor: "kernel" }),
          );
          return {
            runId,
            status: "failed",
            terminal: true,
            reason: "amendment_rejected",
            state: Object.fromEntries(persisted.cursor.stateEntries),
            events: safeReadRun(db, runId),
          };
        }
        throw new Error(`run ${runId} is paused at awaiting-amendment: pass approveAmendment=true to resume`);
      }
      amendmentApproved = persisted.cursor.pendingProposal !== null;
      // Recorded: the id is written into the amendment events; replay reads it from the log.
      // Always its own id; the caller's humanApprovalId stays with the pending call's approval.
      const generatedAmendId = `amend-${wallClock()}-${entropyHex(4)}`;
      if (persisted.cursor.pendingProposal) {
        const pending = persisted.cursor.pendingProposal;
        const widenedTools = Array.from(new Set([...persisted.planEnvelope.allowedTools, pending.tool]));
        let nextMaxEffect: EffectClass = persisted.planEnvelope.maxEffectClass;
        if (pending.effectiveEffectClass) {
          if (
            EFFECT_CLASS_RANK[pending.effectiveEffectClass] > EFFECT_CLASS_RANK[nextMaxEffect] ||
            pending.effectiveEffectClass === "self_config" ||
            (pending.effectiveEffectClass === "persistent_effect" && nextMaxEffect !== "self_config")
          ) {
            nextMaxEffect = pending.effectiveEffectClass;
          }
        }
        persisted.planEnvelope = {
          ...persisted.planEnvelope,
          allowedTools: widenedTools,
          maxEffectClass: nextMaxEffect,
          allowOutsideRoot:
            pending.inProjectRoot === false ? true : Boolean(persisted.planEnvelope.allowOutsideRoot),
        };
      }
      if (persisted.cursor.pendingSubgraph) {
        const effectiveSubTier =
          desugared.tier === "auto" ? "auto" : (persisted.cursor.pendingSubgraph.manifest.tier ?? desugared.tier);
        const coercedPendingSub: GraphManifestSpec = {
          ...persisted.cursor.pendingSubgraph.manifest,
          tier: effectiveSubTier,
        };
        const subDesugared = desugarManifest(coercedPendingSub, {
          projectRoot: opts.projectRoot,
          outsideRootPolicy: opts.outsideRootPolicy,
          harnessRoot: opts.harnessRoot,
          verifierHooks: opts.verifierHooks,
          registry: activeRegistry(opts.registry, activeToolsets),
          nestingDepth: persisted.cursor.pendingSubgraph.nestingDepth ?? 1,
          parentRetryMultiplier:
            persisted.cursor.pendingSubgraph.parentRetryMultiplier ?? desugared.maxRetryProduct,
          pathPrefix: persisted.cursor.pendingSubgraph.pathPrefix ?? persisted.cursor.pendingSubgraph.nodeId,
        });
        const narrowing = validateAmendmentConstraints(getPinnedConstraints(db, runId), coercedPendingSub.constraints ?? []);
        if (!narrowing.ok) {
          withLogWriteRetry("finishRun.amendment_rejected", () =>
            finishRun(db, runId, "run.failed", { reason: "amendment_rejected", detail: narrowing.reason }, "failed", {
              actor: "kernel",
            }),
          );
          return {
            runId,
            status: "failed",
            terminal: true,
            reason: "amendment_rejected",
            state: Object.fromEntries(persisted.cursor.stateEntries),
            events: safeReadRun(db, runId),
          };
        }
        const widenedTools = Array.from(
          new Set([...persisted.planEnvelope.allowedTools, ...subDesugared.planEnvelope.allowedTools]),
        );
        let nextMaxEffect: EffectClass = persisted.planEnvelope.maxEffectClass;
        if (
          EFFECT_CLASS_RANK[subDesugared.maxEffectClass] > EFFECT_CLASS_RANK[nextMaxEffect] ||
          subDesugared.maxEffectClass === "self_config" ||
          (subDesugared.maxEffectClass === "persistent_effect" && nextMaxEffect !== "self_config")
        ) {
          nextMaxEffect = subDesugared.maxEffectClass;
        }
        persisted.planEnvelope = {
          ...persisted.planEnvelope,
          allowedTools: widenedTools,
          maxEffectClass: nextMaxEffect,
          allowOutsideRoot:
            subDesugared.hasOutsideRootWrite ||
            subDesugared.planEnvelope.allowOutsideRoot === true ||
            Boolean(persisted.planEnvelope.allowOutsideRoot),
        };
      }
      persisted.registrySnapshot = pinAmendedTools(
        persisted.registrySnapshot,
        persisted.planEnvelope,
        activeRegistry(opts.registry, activeToolsets),
      );
      withLogWriteRetry("plan.amendment_approved", () =>
        appendEvent(
          db,
          runId,
          "plan.amendment_approved",
          {
            approvedBy: opts.program !== undefined ? `agent:${opts.program}` : "user",
            humanApprovalId: generatedAmendId,
            updatedEnvelope: persisted.planEnvelope,
            ...programField,
          },
          { actor: "user" },
        ),
      );
      const amended = persisted.cursor.pendingProposal;
      if (opts.grantScope === "run" && amended && !isStaleMcpGrant(db, runId, amended, opts, activeToolsets)) {
        grantForResume(db, runId, amended, opts, persisted.planEnvelope, persisted.activeToolsets);
      }
    } else if (lastPauseReason === "budget_threshold") {
      withLogWriteRetry("recordBudgetReset", () => recordBudgetReset(db, runId, opts.budgetGrant ?? {}));
    } else if (
      lastPauseReason === "repeated_call" ||
      lastPauseReason === "repeated_failures" ||
      lastPauseReason === "no_progress"
    ) {
      if (opts.answer === undefined && !opts.humanApprovalId && opts.ackDrift !== true) {
        throw new Error(
          `run ${runId} is paused on breaker '${lastPauseReason}': pass answer or humanApprovalId to resume`,
        );
      }
      withLogWriteRetry("ask.resolved.breaker", () =>
        appendEvent(
          db,
          runId,
          "ask.resolved",
          {
            resumedFromBreaker: lastPauseReason,
            ...(opts.answer !== undefined ? { answer: opts.answer } : {}),
            ...(opts.humanApprovalId ? { humanApprovalId: opts.humanApprovalId } : {}),
            ...programField,
          },
          { actor: "user" },
        ),
      );
      persisted.cursor.consecutiveFailures = 0;
      persisted.cursor.callHistory = [];
      persisted.cursor.observations = boundObservations([
        ...persisted.cursor.observations,
        {
          kind: "breaker_resumed",
          pauseReason: lastPauseReason,
          guidance: opts.answer ?? opts.humanApprovalId ?? "resumed",
        },
      ]);
      if (opts.answer !== undefined) {
        const stateMap = new Map<string, unknown>(persisted.cursor.stateEntries);
        stateMap.set("lastAskAnswer", opts.answer);
        persisted.cursor.stateEntries = Array.from(stateMap.entries());
      }
      effectiveApprovalId = undefined;
    } else if (lastPauseReason === "awaiting-ask") {
      if (persisted.cursor.pendingProposal !== null) {
        if (persisted.cursor.pendingProposal.tool === "ask_user") {
          if (opts.denyAsk || opts.grantScope !== undefined) {
            throw new Error(`run ${runId} is paused on ask_user: denyAsk and grantScope only apply to tool-approval asks`);
          }
          if (opts.answer === undefined) {
            throw new Error(`run ${runId} is paused on ask_user: pass answer to resume`);
          }
          withLogWriteRetry("ask.resolved.ask_user", () =>
            appendEvent(db, runId, "ask.resolved", { answer: opts.answer, ...programField }, { actor: "user" }),
          );
          askAnswer = opts.answer;
        } else {
          const pending = persisted.cursor.pendingProposal;
          const isHookCard = pending.outsideItem?.kind === "hook" || pending.outsideItem?.kind === "language-server";
          if (opts.denyAsk) {
            if (isHookCard) {
              withLogWriteRetry("ask.resolved.hook_refused", () =>
                appendEvent(
                  db,
                  runId,
                  "ask.resolved",
                  {
                    denied: true,
                    refusedBy: "person",
                    outsideItem: pending.outsideItem,
                    ...(opts.denyReason ? { reason: opts.denyReason } : {}),
                    ...programField,
                  },
                  { actor: "user" },
                ),
              );
            } else {
              withLogWriteRetry("grant.denied", () =>
                denyPendingAsk(db, runId, pending, resumeGrantContext(db, runId, opts, persisted.planEnvelope, persisted.activeToolsets), opts.denyReason, opts.denyHuman, opts.program),
              );
              if (pending.outsideItem) {
                withLogWriteRetry("tool.denied.outside_item", () =>
                  appendEvent(
                    db,
                    runId,
                    "tool.denied",
                    {
                      nodeId: pending.nodeId,
                      tool: pending.tool,
                      reason: opts.denyReason ?? "refused by person",
                      refusedBy: "person",
                      outsideItem: pending.outsideItem,
                      ...programField,
                    },
                    { parentId: pending.proposalEventId, actor: "kernel" },
                  ),
                );
              }
            }
          } else {
            if (!opts.humanApprovalId) {
              throw new Error(`run ${runId} is paused on tool approval ask: pass humanApprovalId to resume`);
            }
            if (opts.grantScope === "run" && !isHookCard && !isStaleMcpGrant(db, runId, pending, opts, activeToolsets)) {
              grantForResume(db, runId, pending, opts, persisted.planEnvelope, persisted.activeToolsets);
            }
            withLogWriteRetry("ask.resolved.tool", () =>
              appendEvent(db, runId, "ask.resolved", { humanApprovalId: opts.humanApprovalId, ...programField }, { actor: "user" }),
            );
          }
        }
      } else if (
        persisted.cursor.pendingUnverifiedEventIds &&
        persisted.cursor.pendingUnverifiedEventIds.length > 0
      ) {
        const unverifiedIds = persisted.cursor.pendingUnverifiedEventIds;
        if (opts.rejectUnverified) {
          withLogWriteRetry("ask.resolved.reject_unverified", () =>
            appendEvent(
              db,
              runId,
              "ask.resolved",
              { rejectedUnverifiedEffectIds: unverifiedIds, ...programField },
              { actor: "user" },
            ),
          );
          withLogWriteRetry("finishRun.unverified_rejected", () =>
            finishRun(
              db,
              runId,
              "run.failed",
              { reason: "unverified_effect", unverifiedEventIds: unverifiedIds },
              "failed",
              { actor: "kernel" },
            ),
          );
          return {
            runId,
            status: "failed",
            terminal: true,
            reason: "unverified_effect",
            unverifiedEventIds: unverifiedIds,
            state: Object.fromEntries(persisted.cursor.stateEntries),
            events: safeReadRun(db, runId),
          };
        }
        if (!opts.humanApprovalId) {
          throw new Error(
            `run ${runId} is paused on unverified active effects [${unverifiedIds.join(", ")}]: pass humanApprovalId to confirm or rejectUnverified=true to fail`,
          );
        }
        withLogWriteRetry("ask.resolved.unverified_ack", () =>
          appendEvent(
            db,
            runId,
            "ask.resolved",
            { humanApprovalId: opts.humanApprovalId, ackUnverifiedEffectIds: unverifiedIds, ...programField },
            { actor: "user" },
          ),
        );
        persisted.cursor.pendingUnverifiedEventIds = null;
        effectiveApprovalId = undefined;
      } else {
        if (opts.answer === undefined && !opts.humanApprovalId) {
          throw new Error(`run ${runId} is paused on AskNode: pass answer or humanApprovalId to resume`);
        }
        withLogWriteRetry("ask.resolved.node", () =>
          appendEvent(
            db,
            runId,
            "ask.resolved",
            {
              ...(opts.answer !== undefined ? { answer: opts.answer } : {}),
              ...(opts.humanApprovalId ? { humanApprovalId: opts.humanApprovalId } : {}),
              ...programField,
            },
            { actor: "user" },
          ),
        );
        if (opts.answer !== undefined) {
          const stateMap = new Map<string, unknown>(persisted.cursor.stateEntries);
          stateMap.set("lastAskAnswer", opts.answer);
          persisted.cursor.stateEntries = Array.from(stateMap.entries());
        }
        effectiveApprovalId = undefined;
      }
    }

    const hasPendingSubgraphAmendment =
      lastPauseReason === "awaiting-amendment" && Boolean(persisted.cursor.pendingSubgraph);
    if (!persisted.cursor.pendingProposal && !hasPendingSubgraphAmendment) {
      effectiveApprovalId = undefined;
      amendmentApproved = false;
    }

    // Lock before the run leaves paused, or another process's sweep can interrupt it.
    if (opts.stateDir) {
      acquireRunProcessLock(opts.stateDir, runId);
      runLockTaken = true;
    }
    withLogWriteRetry("setRunStatus.running", () => setRunStatus(db, runId, "running", "user"));
    persisted = seedV1Transcript(db, persisted);
    leaseHandedOff = true;
    const resumeOpts = opts.promptParts === undefined && persisted.promptParts !== undefined ? { ...opts, promptParts: persisted.promptParts } : opts;
    const resumeOutsideHash = persisted.cursor.pendingProposal?.outsideItem?.hash;
    return await executeFromState(db, desugared, persisted, resumeOpts, {
      humanApprovalId: effectiveApprovalId,
      amendmentApproved,
      askAnswer,
      ...(opts.answerOrigin !== undefined ? { answerOrigin: opts.answerOrigin } : {}),
      ...(opts.program !== undefined ? { program: opts.program } : {}),
      ...(denyNote !== undefined ? { denyNote } : {}),
      ...(opts.outsideApprover !== undefined ? { outsideApprover: opts.outsideApprover } : {}),
      ...(resumeOutsideHash !== undefined ? { outsideShownHash: resumeOutsideHash } : {}),
      heldLease,
      notes: resumeNotes,
      runLockHeld: Boolean(opts.stateDir),
    });
  } catch (err) {
    if (err instanceof LogUnwritableFailure || getSqliteErrorInfo(err).isStorage) {
      return enterMaintenanceReadOnly(
        db,
        runId,
        Object.fromEntries(persisted.cursor.stateEntries),
        err instanceof Error ? err.message : String(err),
        () => {
          if (heldLease && !leaseHandedOff) {
            releaseWorkspaceLease(db, runId, heldLease);
            heldLease = null;
          }
        },
      );
    }
    throw err;
  } finally {
    if (heldLease && !leaseHandedOff) {
      try {
        releaseWorkspaceLease(db, runId, heldLease);
      } catch {}
    }
    if (runLockTaken) releaseRunProcessLock(opts.stateDir, runId);
  }
}
