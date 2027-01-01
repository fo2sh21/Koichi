import type { SqlDb as Database } from "../core/sqlite.ts";
import { appendEvent, setRunStatus, startRun, sweepOrphans, withEventTransaction } from "../core/event-log.ts";
import { capturePauseSnapshot } from "../core/lease.ts";
import { acquireRunProcessLock, defaultStateDir, releaseRunProcessLock, writeManifest } from "../core/state-dir.ts";
import { fewerStopsOn } from "./engine/fewer-stops.ts";
import { settleWorkspace } from "./engine/model-written.ts";
import { ALLOW_ALL_AUTO, recordAlwaysAllowGrant, recordGrant } from "../gateway/grants.ts";
import { ensurePlanDir } from "../gateway/plan-carve.ts";
import { withEntryRegistry } from "./engine/entry-registry.ts";
import { desugarManifest } from "./desugar.ts";
import { DESUGAR_VERSION } from "./desugar-version.ts";
import { evaluatePlanGate, pinInitialConstraints } from "./gate.ts";
import { appendHandover, buildHandoverSeed } from "../core/handover.ts";
import { createCheckpoint } from "../core/checkpoints.ts";
import { ingestTranscriptItems, scrubTranscriptItem, type TranscriptEntry } from "../core/transcript.ts";
import { recordUserRules } from "./engine/ledger-hooks.ts";
import { entryPromptOf, undeliveredInput } from "./engine/undelivered-input.ts";
import { type GraphManifestSpec } from "./nodes.ts";

export type {
  CursorFrame,
  GraphExecutorOptions,
  GraphRunOutcome,
  PendingProposalState,
  PendingSubgraphState,
  PersistedGraphState,
  ResumeGraphOptions,
  RunAttachment,
  SubgraphStackFrame,
} from "./engine/types.ts";
import type { GraphExecutorOptions, GraphRunOutcome, PersistedGraphState } from "./engine/types.ts";
import {
  LogUnwritableFailure,
  enterMaintenanceReadOnly,
  getSqliteErrorInfo,
  safeReadRun,
  withLogWriteRetry,
} from "./engine/log-retry.ts";
import { executeFromState } from "./engine/interpreter.ts";
export { resumeGraph } from "./engine/resume.ts";

export async function runGraph(
  db: Database,
  runId: string,
  manifest: GraphManifestSpec,
  optsIn: GraphExecutorOptions,
): Promise<GraphRunOutcome> {
  const opts = withEntryRegistry(optsIn);
  const desugared = desugarManifest(manifest, {
    projectRoot: opts.projectRoot,
    outsideRootPolicy: opts.outsideRootPolicy,
    harnessRoot: opts.harnessRoot,
    verifierHooks: opts.verifierHooks,
    registry: opts.registry,
  });

  if (opts.alwaysAllow === true && desugared.tier === "auto") throw new Error(ALLOW_ALL_AUTO);
  // A run row without a live lock is an orphan to every other process's sweep.
  if (opts.stateDir) acquireRunProcessLock(opts.stateDir, runId);
  try {
    withLogWriteRetry("startRun", () =>
      startRun(db, runId, {
        tier: desugared.tier,
        profile: desugared.profile,
        maxSteps: opts.maxSteps,
        maxTokens: opts.maxTokens,
        maxCostUsd: opts.maxCostUsd,
      }),
    );

    if (opts.mode === "plan" && opts.stateDir) ensurePlanDir(opts.stateDir, runId);
    if (opts.alwaysAllow === true) {
      withLogWriteRetry("recordAlwaysAllowGrant", () => recordAlwaysAllowGrant(db, runId, opts.registry.version));
    }
    for (const grant of opts.seedGrants ?? []) {
      if (grant.scope === "run") withLogWriteRetry("seedGrant", () => recordGrant(db, runId, grant, "user"));
    }
    withLogWriteRetry("sweepOrphans", () => sweepOrphans(db, runId, { stateDir: opts.stateDir }));
    const handoverSeed = opts.handover
      ? withLogWriteRetry("handover.seed", () =>
          buildHandoverSeed(db, opts.handover!.fromRunId, opts.handover!.untilSeq, {
            stateDir: opts.stateDir,
            projectRoot: opts.projectRoot,
          }),
        )
      : null;
    if (handoverSeed && opts.handover) {
      const carried = undeliveredInput(db, opts.stateDir, opts.handover.fromRunId, opts.handover.untilSeq);
      const ownPrompt = entryPromptOf(manifest);
      const ownScrubbed = ownPrompt !== undefined ? scrubTranscriptItem({ kind: "user_text", text: ownPrompt }).item : undefined;
      const carry = carried && !(ownScrubbed?.kind === "user_text" && ownScrubbed.text === carried.item.text) ? carried : null;
      if (opts.handover.note && !carry) handoverSeed.items.push({ source: "harness", item: { kind: "note", text: opts.handover.note } });
      const cut = opts.handover.untilSeq === undefined ? undefined : { seq: opts.handover.untilSeq };
      withLogWriteRetry("session.handover", () =>
        withEventTransaction(db, () => {
          appendHandover(db, runId, opts.handover!.fromRunId, handoverSeed, {
            snapshotHash: desugared.registrySnapshot.snapshotHash,
            registryVersion: desugared.registrySnapshot.registryVersion ?? null,
          }, cut);
          if (carry) {
            const entries: TranscriptEntry[] = [{ source: "user", item: carry.item }];
            if (opts.handover!.note) entries.push({ source: "harness", item: { kind: "note", text: opts.handover!.note } });
            const stored = ingestTranscriptItems(db, entries, carry.parts);
            const ev = appendEvent(db, runId, "transcript.append", { items: stored.meta }, { actor: "kernel" });
            recordUserRules({ db, runId, opts }, ev.seq, entries, stored.items, carry.parts);
          }
        }),
      );
    }
    withLogWriteRetry("pinInitialConstraints", () => pinInitialConstraints(db, runId, desugared.constraints));

    const initialPersisted: PersistedGraphState = {
      v: 2,
      desugarVersion: DESUGAR_VERSION,
      runId,
      manifest,
      registrySnapshot: desugared.registrySnapshot,
      planEnvelope: desugared.planEnvelope,
      ...((handoverSeed && Object.keys(handoverSeed.readSet).length > 0) || opts.seedReadSet
        ? { readSet: { ...(handoverSeed?.readSet ?? {}), ...(opts.seedReadSet ?? {}) } }
        : {}),
      ...(handoverSeed && handoverSeed.modelWritten.length > 0 ? { modelWritten: [...handoverSeed.modelWritten] } : {}),
      ...(handoverSeed?.todo && handoverSeed.todo.length > 0 ? { todo: handoverSeed.todo.map((t) => ({ ...t })) } : {}),
      ...(handoverSeed?.providerSessionId !== undefined ? { sessionId: handoverSeed.providerSessionId } : {}),
      ...(handoverSeed && handoverSeed.activeToolsets.length > 0 ? { activeToolsets: [...handoverSeed.activeToolsets] } : {}),
      ...(opts.promptParts && opts.promptParts.length > 0
        ? { promptParts: opts.promptParts.map((p) => ({ text: p.text, origin: p.origin, ...(p.program !== undefined ? { program: p.program } : {}) })) }
        : {}),
      cursor: {
        currentNodeId: desugared.entryNodeId,
        frames: [],
        stateEntries: [],
        observations: [],
        trackedPaths: [],
        consecutiveFailures: 0,
        callHistory: [],
        repairCounts: [],
        pendingProposal: null,
        pendingSubgraph: null,
        pendingUnverifiedEventIds: null,
      },
    };

    const planRef = opts.stateDir ? writeManifest(opts.stateDir, initialPersisted) : null;
    const logPlanState = (ref: string): void => {
      appendEvent(
        db,
        runId,
        "plan.state",
        { planRef: ref, registrySnapshotHash: desugared.registrySnapshot.snapshotHash },
        { actor: "kernel" },
      );
    };
    const gateRes = withLogWriteRetry("evaluatePlanGate", () =>
      withEventTransaction(db, () => {
        if (planRef) logPlanState(planRef);
        const res = evaluatePlanGate(db, runId, desugared, {
          approvePlan: opts.approvePlan,
          ...(opts.heldReplay || fewerStopsOn(opts, desugared.tier) ? { judgeAtCall: true } : {}),
          verifierHooks: opts.verifierHooks,
          registry: opts.registry,
        });
        if (res.status === "approved") setRunStatus(db, runId, "running", "kernel");
        return res;
      }),
    );

    if (gateRes.status === "failed") {
      return {
        runId,
        status: "failed",
        terminal: true,
        reason: gateRes.reason,
        state: {},
        events: safeReadRun(db, runId),
      };
    }

    if (gateRes.status === "paused") {
      const stateDir = opts.stateDir ?? defaultStateDir();
      if (!opts.stateDir) {
        const pausedRef = writeManifest(stateDir, initialPersisted);
        withLogWriteRetry("plan.state", () => logPlanState(pausedRef));
      }
      withLogWriteRetry("capturePauseSnapshot", () =>
        capturePauseSnapshot(db, runId, [], stateDir, opts.harnessRoot),
      );
      return {
        runId,
        status: "paused",
        terminal: false,
        pauseReason: gateRes.reason,
        state: {},
        events: safeReadRun(db, runId),
      };
    }

    if (opts.turnCheckpoint === true) {
      await settleWorkspace(opts.projectRoot, opts.stateDir);
      withLogWriteRetry("createCheckpoint.PRE_TURN", () =>
        createCheckpoint(db, runId, {
          label: "PRE_TURN",
          registry: opts.registry,
          projectRoot: opts.projectRoot,
          allowedRoots: opts.outsideRootPolicy?.allowedRoots,
          stateDir: opts.stateDir,
          harnessRoot: opts.harnessRoot,
        }),
      );
    }
    return await executeFromState(db, desugared, initialPersisted, opts, { runLockHeld: Boolean(opts.stateDir) });
  } catch (err) {
    if (err instanceof LogUnwritableFailure || getSqliteErrorInfo(err).isStorage) {
      return enterMaintenanceReadOnly(
        db,
        runId,
        {},
        err instanceof Error ? err.message : String(err),
      );
    }
    throw err;
  } finally {
    if (opts.stateDir) releaseRunProcessLock(opts.stateDir, runId);
  }
}
