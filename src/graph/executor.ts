import type { SqlDb as Database } from "../core/sqlite.ts";
import { entropyHex, entropySeed, wallClock } from "../core/clock.ts";
import {
  appendEvent,
  budgetWindowStatus,
  finishRun,
  readRun,
  recordBudgetReset,
  setRunStatus,
  startRun,
  sweepOrphans,
  type LogEvent,
  type ResetBudgetWindowOptions,
} from "../core/event-log.ts";
import {
  acquireWorkspaceLease,
  capturePauseSnapshot,
  releaseWorkspaceLease,
  verifyPauseSnapshotOnResume,
  verifyWritePathFence,
  WorkspaceLeaseConflictError,
  type AcquiredWorkspaceLease,
} from "../core/lease.ts";
import { createCheckpoint } from "../core/checkpoints.ts";
import {
  acquireRunProcessLock,
  discardStagingPayload,
  promoteStagingToBlob,
  readManifest,
  releaseRunProcessLock,
  sha256Hex,
  writeManifest,
  writeStagingPayload,
} from "../core/state-dir.ts";
import { deepFreeze } from "../executor/executor.ts";
import { check, getAlwaysAllow, setAlwaysAllow, type Mode, type OutsideRootPolicy, type PlanEnvelope } from "../gateway/gateway.ts";
import { EFFECT_CLASS_RANK, hashCanonicalPath, type EffectClass, type Reversibility } from "../tools/contracts.ts";
import { defaultRegistry, toolFingerprint, type ToolRegistry } from "../tools/registry.ts";
import { argsForDeferredResumeCheck, formatProposalArgsForLog } from "../tools/write_file.ts";
import {
  captureRegistrySnapshot,
  collectUsedTools,
  desugarManifest,
  verifyRegistrySnapshotParity,
  type DesugaredGraph,
  type DesugaredNode,
  type RegistrySnapshot,
} from "./desugar.ts";
import {
  commitPlanApprovalFromPause,
  evaluatePlanGate,
  pinInitialConstraints,
  verifyStaticMaxSurface,
} from "./gate.ts";
import {
  type GraphManifestSpec,
  type ModelToolProposal,
  type ModelTurnHandler,
  type NodeExecutionContextInput,
} from "./nodes.ts";
import {
  createSealedNodeRuntime,
  type ModelTurnKernelOutcome,
  type ModelTurnKernelRequest,
  type SealedNodeRuntime,
  type ToolDispatchResult,
} from "./runtime.ts";
import { executeVerifyNode, verifyCompletionIntegrity, type HostVerifierFn } from "./verifier.ts";

export interface CursorFrame {
  frameId: string;
  nodeId: string;
  kind: string;
  iteration: number;
  maxIterations: number;
  repairRound: number;
  bodyNodeId?: string | null;
}

export interface PendingProposalState {
  proposalEventId: number;
  nodeId: string;
  tool: string;
  args: unknown;
  deferred: boolean;
  contentSha256?: string;
  askScope?: string;
  amendmentRequired?: boolean;
  effectiveEffectClass?: EffectClass;
  inProjectRoot?: boolean;
  stopReasonAfterPending?: "completed" | "abstain" | "continue";
  remainingProposals?: ModelToolProposal[];
  canonicalAbs?: string;
  nodeReversibility?: Reversibility;
}

export interface PendingSubgraphState {
  nodeId: string;
  pathPrefix?: string;
  manifest: GraphManifestSpec;
  nestingDepth?: number;
  parentRetryMultiplier?: number;
  remainingProposals?: ModelToolProposal[];
  stopReasonAfterSubgraph?: "completed" | "abstain" | "continue";
  outerNodeReversibility?: Reversibility;
}

export interface SubgraphStackFrame {
  nodeId: string;
  pathPrefix: string;
  manifest: GraphManifestSpec;
  nestingDepth: number;
  parentRetryMultiplier: number;
  currentNodeId: string | null;
  frames: CursorFrame[];
  parentCurrentNodeId: string | null;
  parentFrames: CursorFrame[];
  remainingProposals?: ModelToolProposal[];
  stopReasonAfterSubgraph?: "completed" | "abstain" | "continue";
  outerNodeReversibility?: Reversibility;
}

export interface PersistedGraphState {
  runId: string;
  manifest: GraphManifestSpec;
  registrySnapshot: RegistrySnapshot;
  planEnvelope: PlanEnvelope;
  cursor: {
    currentNodeId: string | null;
    frames: CursorFrame[];
    stateEntries: [string, unknown][];
    observations: unknown[];
    trackedPaths: string[];
    consecutiveFailures: number;
    callHistory: { sig: string; resultHash: string }[];
    repairCounts: [string, number][];
    pendingProposal: PendingProposalState | null;
    pendingSubgraph?: PendingSubgraphState | null;
    subgraphStack?: SubgraphStackFrame[];
    pendingUnverifiedEventIds?: number[] | null;
  };
}

export interface GraphExecutorOptions {
  mode: Mode;
  projectRoot: string;
  outsideRootPolicy?: OutsideRootPolicy;
  alwaysAllow?: boolean;
  approvePlan?: boolean;
  maxSteps?: number;
  maxTokens?: number;
  maxCostUsd?: number;
  notifyOnly?: boolean;
  stateDir?: string;
  harnessRoot?: string;
  modelHandler?: ModelTurnHandler;
  verifierHooks?: ReadonlyMap<string, HostVerifierFn>;
  repeatedCallWarn?: number;
  repeatedCallPause?: number;
  maxConsecutiveFailures?: number;
  inactivityWatchdogMs?: number;
  beforeToolResultCommit?: (info: { tool: string; approvedEventId: number; proposalId: number }) => void | Promise<void>;
  /** The run's tool registry (default: `defaultRegistry()`); pinned by version in the plan. */
  registry?: ToolRegistry;
}

export interface ResumeGraphOptions extends Omit<GraphExecutorOptions, "approvePlan"> {
  approvePlan?: boolean;
  approveAmendment?: boolean;
  humanApprovalId?: string;
  answer?: unknown;
  ackDrift?: boolean;
  /** Re-approve a run whose used tools changed since it was pinned; re-pins the registry. */
  ackRegistryChange?: boolean;
  rejectUnverified?: boolean;
  budgetGrant?: ResetBudgetWindowOptions;
}

export interface GraphRunOutcome {
  runId: string;
  status: "succeeded" | "failed" | "paused" | "cancelled" | "timed_out" | "interrupted";
  terminal: boolean;
  reason?: string;
  subReason?: string;
  pauseReason?: string;
  driftDetected?: boolean;
  /** Set with `pauseReason: "registry-changed"`: the used tools that changed since the pin. */
  registryChanged?: string[];
  maintenanceReadOnly?: boolean;
  unverifiedEventIds?: number[];
  state: Record<string, unknown>;
  events: LogEvent[];
}

class WatchdogTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WatchdogTimeoutError";
  }
}

class LogUnwritableFailure extends Error {
  constructor(operation: string, causeMessage: string) {
    super(`${operation}: ${causeMessage}`);
    this.name = "LogUnwritableFailure";
  }
}

function getSqliteErrorInfo(err: unknown): { code: string; msg: string; isBusy: boolean; isStorage: boolean } {
  const msg = err instanceof Error ? err.message : String(err);
  const rawCode = (err as { code?: unknown } | null)?.code;
  const code = typeof rawCode === "string" ? rawCode : "";
  const isBusy =
    code.startsWith("SQLITE_BUSY") ||
    code.startsWith("SQLITE_LOCKED") ||
    /database is locked|database table is locked/i.test(msg);
  const isStorage =
    isBusy ||
    code.startsWith("SQLITE_READONLY") ||
    code.startsWith("SQLITE_FULL") ||
    code.startsWith("SQLITE_IOERR") ||
    code.startsWith("SQLITE_CORRUPT") ||
    code.startsWith("SQLITE_PERM") ||
    code.startsWith("SQLITE_CANTOPEN") ||
    /readonly database|database or disk is full|disk I\/O error|query_only|log_unwritable/i.test(msg);
  return { code, msg, isBusy, isStorage };
}

function withLogWriteRetry<T>(operation: string, fn: () => T): T {
  let lastErr: unknown;
  const maxAttempts = 2; // 1 initial attempt + 1 bounded retry per 37 §4
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      const info = getSqliteErrorInfo(err);
      if (!info.isStorage) {
        throw err;
      }
      // Transient BUSY or persistent storage failure both retry at most once synchronously, then enter fail-closed maintenance-read-only
    }
  }
  const finalInfo = getSqliteErrorInfo(lastErr);
  throw new LogUnwritableFailure(operation, finalInfo.msg);
}

async function withLogWriteRetryAsync<T>(operation: string, fn: () => Promise<T>): Promise<T> {
  let lastErr: unknown;
  const maxAttempts = 2;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const info = getSqliteErrorInfo(err);
      if (!info.isStorage) {
        throw err;
      }
    }
  }
  const finalInfo = getSqliteErrorInfo(lastErr);
  throw new LogUnwritableFailure(operation, finalInfo.msg);
}

function safeReadRun(db: Database, runId: string): LogEvent[] {
  try {
    return readRun(db, runId);
  } catch {
    return [];
  }
}

function enterMaintenanceReadOnly(
  db: Database,
  runId: string,
  stateObj: Record<string, unknown>,
  detail: string,
  releaseLeaseFn?: () => void,
): GraphRunOutcome {
  try {
    releaseLeaseFn?.();
  } catch {}
  try {
    const row = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
    if (row && !["succeeded", "failed", "cancelled", "timed_out", "interrupted"].includes(row.status)) {
      finishRun(
        db,
        runId,
        "run.failed",
        { reason: "log_unwritable", detail: detail.slice(0, 500) },
        "failed",
        { actor: "kernel" },
      );
    }
  } catch {
    // Log is completely unwritable: stop mutating state and return maintenanceReadOnly: true cleanly.
  }
  return {
    runId,
    status: "failed",
    terminal: true,
    reason: "log_unwritable",
    maintenanceReadOnly: true,
    state: stateObj,
    events: safeReadRun(db, runId),
  };
}

function canonicalJson(val: unknown): string {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(",")}]`;
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(",")}}`;
}

function stripEphemeralFields(val: unknown): unknown {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(stripEphemeralFields);
  const rec = val as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (k === "mtimeMs" || k === "preMtimeMs" || k === "postMtimeMs" || k === "durationMs") continue;
    out[k] = stripEphemeralFields(v);
  }
  return out;
}

/**
 * The tools a persisted run can reach: its envelope, its manifest, a pending subgraph or stacked
 * subgraph manifests, and the pending proposal. Observations and state are never read.
 */
function usedToolsOf(persisted: PersistedGraphState, envelope: PlanEnvelope): Set<string> {
  const c = persisted.cursor;
  return collectUsedTools(
    envelope.allowedTools,
    persisted.manifest,
    c.pendingSubgraph?.manifest,
    (c.subgraphStack ?? []).map((f) => f.manifest),
    c.pendingProposal ? { tool: c.pendingProposal.tool } : null,
  );
}

/** Pin the fingerprint of tools an approved amendment adds, so later changes to them are seen. */
function pinAmendedTools(snapshot: RegistrySnapshot, envelope: PlanEnvelope, registry: ToolRegistry): RegistrySnapshot {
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

function findLatestPlanStateRef(db: Database, runId: string): string | null {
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

export async function runGraph(
  db: Database,
  runId: string,
  manifest: GraphManifestSpec,
  opts: GraphExecutorOptions,
): Promise<GraphRunOutcome> {
  const desugared = desugarManifest(manifest, {
    projectRoot: opts.projectRoot,
    outsideRootPolicy: opts.outsideRootPolicy,
    harnessRoot: opts.harnessRoot,
    verifierHooks: opts.verifierHooks,
    registry: opts.registry,
  });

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

    // Issue #1 (1a): a caller's alwaysAllow (e.g. CLI --always-allow) becomes per-run policy only
    // through the logged setAlwaysAllow event (phase-2 spec), never as an unlogged side channel.
    if (opts.alwaysAllow === true) {
      withLogWriteRetry("setAlwaysAllow", () => setAlwaysAllow(db, runId, true, "user"));
    }
    withLogWriteRetry("sweepOrphans", () => sweepOrphans(db, runId, { stateDir: opts.stateDir }));
    withLogWriteRetry("pinInitialConstraints", () => pinInitialConstraints(db, runId, desugared.constraints));

    const initialPersisted: PersistedGraphState = {
      runId,
      manifest,
      registrySnapshot: desugared.registrySnapshot,
      planEnvelope: desugared.planEnvelope,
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

    if (opts.stateDir) {
      const planRef = writeManifest(opts.stateDir, initialPersisted);
      withLogWriteRetry("plan.state", () =>
        appendEvent(
          db,
          runId,
          "plan.state",
          { planRef, registrySnapshotHash: desugared.registrySnapshot.snapshotHash },
          { actor: "kernel" },
        ),
      );
    }

    const gateRes = withLogWriteRetry("evaluatePlanGate", () =>
      evaluatePlanGate(db, runId, desugared, {
        approvePlan: opts.approvePlan,
        verifierHooks: opts.verifierHooks,
        registry: opts.registry,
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
      if (opts.stateDir) {
        withLogWriteRetry("capturePauseSnapshot", () =>
          capturePauseSnapshot(db, runId, [], opts.stateDir!, opts.harnessRoot),
        );
      }
      return {
        runId,
        status: "paused",
        terminal: false,
        pauseReason: gateRes.reason,
        state: {},
        events: safeReadRun(db, runId),
      };
    }

    withLogWriteRetry("setRunStatus.running", () => setRunStatus(db, runId, "running", "kernel"));
    return await executeFromState(db, desugared, initialPersisted, opts, {});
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
  }
}

export async function resumeGraph(
  db: Database,
  runId: string,
  opts: ResumeGraphOptions,
): Promise<GraphRunOutcome> {
  const row = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
  if (!row) throw new Error(`run not found: ${runId}`);
  if (row.status !== "paused") {
    throw new Error(`cannot resume run ${runId}: status is '${row.status}' (expected 'paused')`);
  }
  if (opts.alwaysAllow === true && !getAlwaysAllow(db, runId)) {
    withLogWriteRetry("setAlwaysAllow", () => setAlwaysAllow(db, runId, true, "user"));
  }

  const planRef = findLatestPlanStateRef(db, runId);
  if (!planRef) {
    throw new Error(`cannot resume run ${runId}: missing plan.state manifest reference`);
  }
  let persisted = readManifest<PersistedGraphState>(opts.stateDir, planRef);

  let heldLease: AcquiredWorkspaceLease | null = null;
  let leaseHandedOff = false;

  try {
    const parity = verifyRegistrySnapshotParity(
      persisted.registrySnapshot,
      opts.verifierHooks,
      opts.registry,
      usedToolsOf(persisted, persisted.planEnvelope),
    );
    if (!parity.ok && parity.changed) {
      // A tool this run uses changed since it was pinned: ask, never fail. The original pause
      // (and its reason) stays as it is; acking re-pins and resumes it.
      const previous = persisted.registrySnapshot;
      const fresh = captureRegistrySnapshot(opts.verifierHooks, opts.registry);
      if (!opts.ackRegistryChange) {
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
              ackedBy: "user",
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

    // After the parity check, so a removed tool fails the run cleanly instead of throwing here.
    const desugared = desugarManifest(persisted.manifest, {
      projectRoot: opts.projectRoot,
      outsideRootPolicy: opts.outsideRootPolicy,
      harnessRoot: opts.harnessRoot,
      verifierHooks: opts.verifierHooks,
      registry: opts.registry,
    });

    const rootsToLock = [opts.projectRoot, ...(opts.outsideRootPolicy?.allowedRoots ?? [])];
    if (opts.stateDir) {
      try {
        heldLease = acquireWorkspaceLease(db, runId, rootsToLock, { stateDir: opts.stateDir });
      } catch (err) {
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

    if (lastPauseReason === "awaiting-plan-approval") {
      if (!opts.approvePlan) {
        throw new Error(`run ${runId} is paused at awaiting-plan-approval: pass approvePlan=true to resume`);
      }
      const commitRes = withLogWriteRetry("commitPlanApprovalFromPause", () =>
        commitPlanApprovalFromPause(db, runId, persisted.registrySnapshot, opts.verifierHooks, opts.registry, usedToolsOf(persisted, persisted.planEnvelope)),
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
      const generatedAmendId = effectiveApprovalId ?? `amend-${wallClock()}-${entropyHex(4)}`;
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
          registry: opts.registry,
          nestingDepth: persisted.cursor.pendingSubgraph.nestingDepth ?? 1,
          parentRetryMultiplier:
            persisted.cursor.pendingSubgraph.parentRetryMultiplier ?? desugared.maxRetryProduct,
          pathPrefix: persisted.cursor.pendingSubgraph.pathPrefix ?? persisted.cursor.pendingSubgraph.nodeId,
        });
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
        opts.registry ?? defaultRegistry(),
      );
      withLogWriteRetry("plan.amendment_approved", () =>
        appendEvent(
          db,
          runId,
          "plan.amendment_approved",
          {
            approvedBy: "user",
            humanApprovalId: generatedAmendId,
            updatedEnvelope: persisted.planEnvelope,
          },
          { actor: "user" },
        ),
      );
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
          },
          { actor: "user" },
        ),
      );
      persisted.cursor.consecutiveFailures = 0;
      persisted.cursor.callHistory = [];
      persisted.cursor.observations = [
        ...persisted.cursor.observations,
        {
          kind: "breaker_resumed",
          pauseReason: lastPauseReason,
          guidance: opts.answer ?? opts.humanApprovalId ?? "resumed",
        },
      ];
      if (opts.answer !== undefined) {
        const stateMap = new Map<string, unknown>(persisted.cursor.stateEntries);
        stateMap.set("lastAskAnswer", opts.answer);
        persisted.cursor.stateEntries = Array.from(stateMap.entries());
      }
      effectiveApprovalId = undefined;
    } else if (lastPauseReason === "awaiting-ask") {
      if (persisted.cursor.pendingProposal !== null) {
        if (!opts.humanApprovalId) {
          throw new Error(`run ${runId} is paused on tool approval ask: pass humanApprovalId to resume`);
        }
        withLogWriteRetry("ask.resolved.tool", () =>
          appendEvent(db, runId, "ask.resolved", { humanApprovalId: opts.humanApprovalId }, { actor: "user" }),
        );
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
              { rejectedUnverifiedEffectIds: unverifiedIds },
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
            { humanApprovalId: opts.humanApprovalId, ackUnverifiedEffectIds: unverifiedIds },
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

    withLogWriteRetry("setRunStatus.running", () => setRunStatus(db, runId, "running", "user"));
    leaseHandedOff = true;
    return await executeFromState(db, desugared, persisted, opts, {
      humanApprovalId: effectiveApprovalId,
      amendmentApproved,
      heldLease,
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
  }
}

async function executeFromState(
  db: Database,
  desugared: DesugaredGraph,
  persisted: PersistedGraphState,
  opts: GraphExecutorOptions,
  resumeCtx: {
    humanApprovalId?: string;
    amendmentApproved?: boolean;
    heldLease?: AcquiredWorkspaceLease | null;
  },
): Promise<GraphRunOutcome> {
  const runId = persisted.runId;
  const stateMap = new Map<string, unknown>(persisted.cursor.stateEntries);
  const observations: unknown[] = [...persisted.cursor.observations];
  const trackedPaths = new Set<string>(persisted.cursor.trackedPaths);
  const callHistory: { sig: string; resultHash: string }[] = [...persisted.cursor.callHistory];
  const repairCounts = new Map<string, number>(persisted.cursor.repairCounts);
  let consecutiveFailures = persisted.cursor.consecutiveFailures;
  let currentEnvelope: PlanEnvelope = persisted.planEnvelope;
  const pinnedUsedTools = usedToolsOf(persisted, persisted.planEnvelope);
  let singleUseApprovalId: string | undefined = resumeCtx.humanApprovalId;
  let singleUseAmendmentApproved: boolean = Boolean(resumeCtx.amendmentApproved);
  const cloneFramesList = (list: CursorFrame[]): CursorFrame[] => list.map((f) => ({ ...f }));
  const cloneSubStackFrame = (s: SubgraphStackFrame): SubgraphStackFrame => ({
    ...s,
    frames: cloneFramesList(s.frames),
    parentFrames: cloneFramesList(s.parentFrames),
  });
  const activeSubgraphs: SubgraphStackFrame[] = (persisted.cursor.subgraphStack ?? []).map(cloneSubStackFrame);

  const repeatedWarnCap = opts.repeatedCallWarn ?? 3;
  const repeatedPauseCap = opts.repeatedCallPause ?? 5;
  const maxFailuresCap = opts.maxConsecutiveFailures ?? 5;
  const watchdogMs = opts.inactivityWatchdogMs ?? 60_000;

  // Operational: the inactivity watchdog drives liveness only; its timestamps never reach the log.
  let lastProgressAtMs = wallClock();
  let lastModelTurnSig: string | null = null;
  let activeLease: AcquiredWorkspaceLease | null = resumeCtx.heldLease ?? null;
  const needsLeaseUpfront = desugared.maxEffectClass !== "read";

  const markDistinctProgress = (): void => {
    lastProgressAtMs = wallClock(); // operational (watchdog)
  };

  if (opts.stateDir) {
    acquireRunProcessLock(opts.stateDir, runId);
  }

  const releaseActiveLeaseSafe = (): void => {
    if (activeLease) {
      const toRelease = activeLease;
      activeLease = null;
      releaseWorkspaceLease(db, runId, toRelease);
    }
  };

  const saveCursorAndPause = (
    pauseReason: string,
    summaryPayload: Record<string, unknown>,
    currentNodeId: string | null,
    frames: CursorFrame[],
    pendingProposal: PendingProposalState | null,
    parentEventId?: number | null,
    pendingSubgraph?: PendingSubgraphState | null,
    pendingUnverifiedEventIds?: number[] | null,
  ): GraphRunOutcome => {
    let savedTopNodeId = currentNodeId;
    let savedTopFrames = frames;
    let savedSubgraphStack: SubgraphStackFrame[] | undefined;
    if (activeSubgraphs.length > 0) {
      savedSubgraphStack = activeSubgraphs.map(cloneSubStackFrame);
      const top = savedSubgraphStack[savedSubgraphStack.length - 1];
      top.currentNodeId = currentNodeId;
      top.frames = cloneFramesList(frames);
      savedTopNodeId = savedSubgraphStack[0].parentCurrentNodeId;
      savedTopFrames = cloneFramesList(savedSubgraphStack[0].parentFrames);
    }
    const nextPersisted: PersistedGraphState = {
      runId,
      manifest: persisted.manifest,
      registrySnapshot: persisted.registrySnapshot,
      planEnvelope: currentEnvelope,
      cursor: {
        currentNodeId: savedTopNodeId,
        frames: savedTopFrames,
        stateEntries: Array.from(stateMap.entries()),
        observations,
        trackedPaths: Array.from(trackedPaths),
        consecutiveFailures,
        callHistory,
        repairCounts: Array.from(repairCounts.entries()),
        pendingProposal,
        pendingSubgraph: pendingSubgraph ?? null,
        ...(savedSubgraphStack ? { subgraphStack: savedSubgraphStack } : {}),
        pendingUnverifiedEventIds: pendingUnverifiedEventIds ?? null,
      },
    };
    if (opts.stateDir) {
      const planRef = writeManifest(opts.stateDir, nextPersisted);
      withLogWriteRetry("plan.state.pause", () =>
        appendEvent(db, runId, "plan.state", { planRef }, { actor: "kernel" }),
      );
      withLogWriteRetry("capturePauseSnapshot", () =>
        capturePauseSnapshot(db, runId, Array.from(trackedPaths), opts.stateDir!, opts.harnessRoot),
      );
    }
    releaseActiveLeaseSafe();
    withLogWriteRetry("finishRun.paused", () =>
      finishRun(
        db,
        runId,
        "run.paused",
        { ...summaryPayload, reason: pauseReason },
        "paused",
        { parentId: parentEventId ?? null, actor: "kernel" },
      ),
    );
    return {
      runId,
      status: "paused",
      terminal: false,
      pauseReason,
      ...(pendingUnverifiedEventIds ? { unverifiedEventIds: pendingUnverifiedEventIds } : {}),
      state: Object.fromEntries(stateMap.entries()),
      events: safeReadRun(db, runId),
    };
  };

  const failRunWithReason = (
    reason: string,
    detail?: string,
    parentEventId?: number | null,
    subReason?: string,
  ): GraphRunOutcome => {
    releaseActiveLeaseSafe();
    const row = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
    if (row && !["succeeded", "failed", "cancelled", "timed_out", "interrupted"].includes(row.status)) {
      withLogWriteRetry("finishRun.failed", () =>
        finishRun(
          db,
          runId,
          "run.failed",
          { reason, ...(subReason ? { subReason } : {}), ...(detail ? { detail } : {}) },
          "failed",
          { parentId: parentEventId ?? null, actor: "kernel" },
        ),
      );
    }
    return {
      runId,
      status: "failed",
      terminal: true,
      reason,
      ...(subReason ? { subReason } : {}),
      state: Object.fromEntries(stateMap.entries()),
      events: safeReadRun(db, runId),
    };
  };

  const handleBreakerTrigger = (
    breakerReason: "no_progress" | "repeated_call" | "repeated_failures",
    detail: string,
    summaryPayload: Record<string, unknown>,
    currentNodeId: string | null,
    frames: CursorFrame[],
    parentEventId?: number | null,
  ): GraphRunOutcome => {
    if (desugared.tier === "auto") {
      return failRunWithReason(breakerReason, detail, parentEventId);
    }
    return saveCursorAndPause(
      breakerReason,
      { summary: detail, ...summaryPayload },
      currentNodeId,
      frames,
      null,
      parentEventId,
    );
  };

  const runWithInactivityTimeout = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
    const remainingMs = watchdogMs - (wallClock() - lastProgressAtMs); // operational (watchdog)
    if (remainingMs <= 0) {
      throw new WatchdogTimeoutError(`inactivity watchdog (${watchdogMs}ms) exceeded before ${label}`);
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const p = Promise.resolve().then(fn);
    p.catch(() => {});
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new WatchdogTimeoutError(`inactivity watchdog (${watchdogMs}ms) exceeded during ${label}`));
          }, remainingMs);
        }),
      ]);
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  };

  const checkWatchdog = (currentNodeId: string | null, frames: CursorFrame[]): GraphRunOutcome | null => {
    if (wallClock() - lastProgressAtMs > watchdogMs) { // operational (watchdog)
      return handleBreakerTrigger(
        "no_progress",
        `inactivity watchdog (${watchdogMs}ms) exceeded`,
        { nodeId: currentNodeId },
        currentNodeId,
        frames,
      );
    }
    return null;
  };

  const completeRunOrAwaitUnverified = (
    nodeId: string | null,
    summary: string,
    frames: CursorFrame[],
  ): GraphRunOutcome => {
    const integrity = verifyCompletionIntegrity(db, runId, opts.stateDir, { tier: desugared.tier });
    if (!integrity.ok) {
      if (desugared.tier === "auto") {
        return failRunWithReason("unverified_effect", integrity.reason);
      }
      return saveCursorAndPause(
        "awaiting-ask",
        {
          question:
            "Run has unverified active effects; pass humanApprovalId to confirm or rejectUnverified=true to fail",
          unverifiedEventIds: integrity.unverifiedEventIds ?? [],
        },
        null,
        frames,
        null,
        null,
        null,
        integrity.unverifiedEventIds ?? [],
      );
    }

    releaseActiveLeaseSafe();
    withLogWriteRetry("finishRun.completed", () =>
      finishRun(
        db,
        runId,
        "run.completed",
        { ...(nodeId ? { nodeId } : {}), summary },
        "succeeded",
        { actor: "kernel" },
      ),
    );
    return {
      runId,
      status: "succeeded",
      terminal: true,
      state: Object.fromEntries(stateMap.entries()),
      events: safeReadRun(db, runId),
    };
  };

  const checkBudgetBeforeTurn = (
    currentNodeId: string | null,
    frames: CursorFrame[],
  ): GraphRunOutcome | null => {
    const bwin = budgetWindowStatus(db, runId, { notifyOnly: opts.notifyOnly });
    if (bwin.watchReached && !bwin.watchAlreadyEmitted) {
      withLogWriteRetry("budget.watch", () =>
        appendEvent(
          db,
          runId,
          "budget.watch",
          {
            windowStepsUsed: bwin.windowStepsUsed,
            windowStepsMax: bwin.windowStepsMax,
            windowTokensUsed: bwin.windowTokensUsed,
            windowTokensMax: bwin.windowTokensMax,
            estimatedCostUsd: bwin.estimatedCostUsd,
            windowCostMax: bwin.windowCostMax,
            wrapUpTurnsRemaining: 1,
          },
          { actor: "kernel" },
        ),
      );
    }
    const refreshed = budgetWindowStatus(db, runId, { notifyOnly: opts.notifyOnly });
    if (refreshed.shouldPause) {
      withLogWriteRetry("budget.exceeded", () =>
        appendEvent(
          db,
          runId,
          "budget.exceeded",
          {
            advisory: true,
            stepsUsed: refreshed.stepsUsed,
            stepsMax: refreshed.stepsMax,
            windowStepsUsed: refreshed.windowStepsUsed,
            windowStepsMax: refreshed.windowStepsMax,
            tokensUsed: refreshed.tokensUsed,
            tokensMax: refreshed.tokensMax,
            estimatedCostUsd: refreshed.estimatedCostUsd,
            costMax: refreshed.costMax,
            reasons: refreshed.reasons,
          },
          { actor: "kernel" },
        ),
      );
      return saveCursorAndPause(
        "budget_threshold",
        {
          summary: `Paused at budget threshold: ${refreshed.reasons.join("; ")}`,
          reasons: refreshed.reasons,
          estimatedCostUsd: refreshed.estimatedCostUsd,
        },
        currentNodeId,
        frames,
        null,
      );
    }
    return null;
  };

  const dispatchSingleTool = async (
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
  ): Promise<{
    result: ToolDispatchResult;
    earlyReturn?: GraphRunOutcome;
  }> => {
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
    const breakerFrames = retryCursorNodeId !== undefined && retryFrames ? retryFrames : frames;

    const approvalToUse = singleUseApprovalId;
    singleUseApprovalId = undefined;
    const amendToUse = singleUseAmendmentApproved;
    singleUseAmendmentApproved = false;

    const verdict = check(toolName, deferredResumeMeta ? argsForDeferredResumeCheck(frozenArgs) : frozenArgs, {
      registry: opts.registry,
      mode: opts.mode,
      projectRoot: opts.projectRoot,
      outsideRootPolicy: opts.outsideRootPolicy,
      db,
      runId,
      planEnvelope: currentEnvelope,
      constraints: desugared.constraints,
      humanApprovalId: approvalToUse,
      amendmentApproved: amendToUse,
      nodeReversibility,
      stateDir: opts.stateDir,
      harnessRoot: opts.harnessRoot,
    });

    const stageDeferredIfNeeded = (): void => {
      if (!deferredResumeMeta && formatted.deferred && opts.stateDir) {
        const rec = frozenArgs as {
          path: string;
          content: string;
          mode?: "overwrite" | "create_only";
          expectedSha256?: string;
          expectedMtimeMs?: number;
        };
        writeStagingPayload(
          opts.stateDir,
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
        const early = failRunWithReason(autoReason, verdict.reason, proposalEventId);
        return {
          result: { ok: false, denied: true, error: verdict.reason, earlyOutcome: early },
          earlyReturn: early,
        };
      }

      stageDeferredIfNeeded();

      const pauseReason = verdict.amendmentRequired ? "awaiting-amendment" : "awaiting-ask";
      const early = saveCursorAndPause(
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
      consecutiveFailures++;
      observations.push({ tool: toolName, ok: false, denied: true, error: verdict.reason });
      if (consecutiveFailures >= maxFailuresCap) {
        const retryCursor = retryCursorNodeId !== undefined ? retryCursorNodeId : nextNodeAfterPending;
        const early = handleBreakerTrigger(
          "repeated_failures",
          `${consecutiveFailures} consecutive failures`,
          { nodeId, tool: toolName, failures: consecutiveFailures },
          retryCursor,
          breakerFrames,
          deniedEv.id,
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
      const needsAcquire = !activeLease;
      const needsExpand =
        Boolean(activeLease && verdict.matchedRootReal) &&
        !activeLease!.locks.some((l) => l.rootReal === verdict.matchedRootReal);
      if (needsAcquire || needsExpand) {
        const existingRoots = activeLease ? activeLease.locks.map((l) => l.rootReal) : [];
        const allRoots = needsExpand
          ? [...existingRoots, verdict.matchedRootReal!]
          : [opts.projectRoot, ...(opts.outsideRootPolicy?.allowedRoots ?? [])];
        if (needsExpand) {
          releaseActiveLeaseSafe();
        }
        try {
          activeLease = acquireWorkspaceLease(db, runId, allRoots, { stateDir: opts.stateDir });
        } catch (err) {
          if (err instanceof WorkspaceLeaseConflictError) {
            if (desugared.tier === "auto") {
              if (isDeferred && opts.stateDir && deferredProposalId !== undefined) {
                discardStagingPayload(opts.stateDir, deferredProposalId);
              }
              const early = failRunWithReason("execution_error", err.message, proposalEventId, "lease_conflict");
              return {
                result: { ok: false, error: err.message, earlyOutcome: early },
                earlyReturn: early,
              };
            }
            stageDeferredIfNeeded();
            const early = saveCursorAndPause(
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
        },
        { parentId: proposalEventId, actor: "kernel" },
      ),
    );

    if (verdict.abs) {
      trackedPaths.add(verdict.abs);
    }

    let output: unknown;
    try {
      output = await runWithInactivityTimeout(`tool(${toolName})`, () =>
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
          "no_progress",
          e.message,
          { nodeId, tool: toolName, reason: e.message },
          retryCursor,
          breakerFrames,
          approvedEv.id,
        );
        return {
          result: { ok: false, error: e.message, earlyOutcome: early },
          earlyReturn: early,
        };
      }
      const errMsg = e instanceof Error ? e.message : String(e);
      const errEv = withLogWriteRetry("tool.result.error", () =>
        appendEvent(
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
        ),
      );
      consecutiveFailures++;
      observations.push({ tool: toolName, ok: false, error: errMsg });
      if (consecutiveFailures >= maxFailuresCap) {
        const retryCursor = retryCursorNodeId !== undefined ? retryCursorNodeId : nextNodeAfterPending;
        const early = handleBreakerTrigger(
          "repeated_failures",
          `${consecutiveFailures} consecutive failures`,
          { nodeId, tool: toolName, failures: consecutiveFailures },
          retryCursor,
          breakerFrames,
          errEv.id,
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

    if (def.tier !== "read" && activeLease) {
      const fence = verifyWritePathFence(db, runId, activeLease, approvedEv.id, proposalEventId);
      if (!fence.ok) {
        releaseActiveLeaseSafe();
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
    }

    const liveRunRow = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
    if (liveRunRow && ["interrupted", "cancelled", "failed", "timed_out"].includes(liveRunRow.status)) {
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
                reason: `run_status_${liveRunRow.status}_during_execution`,
              },
              { parentId: approvedEv.id, actor: "kernel" },
            ),
          );
        } catch {}
      }
      const early: GraphRunOutcome = {
        runId,
        status: liveRunRow.status as GraphRunOutcome["status"],
        terminal: true,
        reason: liveRunRow.status,
        state: Object.fromEntries(stateMap.entries()),
        events: safeReadRun(db, runId),
      };
      return {
        result: { ok: false, error: `run became ${liveRunRow.status}`, earlyOutcome: early },
        earlyReturn: early,
      };
    }

    const targetHash = verdict.abs ? hashCanonicalPath(verdict.abs) : null;
    const targetManifestRef = verdict.abs && opts.stateDir ? writeManifest(opts.stateDir, { abs: verdict.abs }) : null;
    const resEv = withLogWriteRetry("tool.result.ok", () =>
      appendEvent(
        db,
        runId,
        "tool.result",
        {
          nodeId,
          proposalId: proposalEventId,
          approvedEventId: approvedEv.id,
          tool: toolName,
          effectClass: verdict.effectiveEffectClass ?? def.effectClass ?? "read",
          reversibility: effectiveReversibility,
          targetHash,
          targetManifestRef,
          humanApprovalId: approvalToUse ?? null,
          ok: true,
          output,
        },
        { parentId: approvedEv.id, actor: "tool" },
      ),
    );

    consecutiveFailures = 0;
    observations.push({ tool: toolName, ok: true, output });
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
      // Only genuinely distinct calls reset the inactivity watchdog timer
      markDistinctProgress();
    }

    if (effectiveRepeat >= repeatedPauseCap) {
      const nextCursorOnRepeat =
        nextCursorNodeId !== undefined
          ? nextCursorNodeId
          : (desugared.edgesByFrom.get(nodeId)?.[0]?.to ?? nodeId);
      const early = handleBreakerTrigger(
        "repeated_call",
        `repeated call (${effectiveRepeat}x) on ${toolName}`,
        { tool: toolName, count: effectiveRepeat },
        nextCursorOnRepeat,
        frames,
        resEv.id,
      );
      return {
        result: { ok: true, output, eventId: resEv.id, earlyOutcome: early },
        earlyReturn: early,
      };
    }

    return {
      result: { ok: true, output, eventId: resEv.id },
    };
  };

  try {
    try {
      if (!activeLease && needsLeaseUpfront && opts.stateDir) {
        const roots = [opts.projectRoot, ...(opts.outsideRootPolicy?.allowedRoots ?? [])];
        try {
          activeLease = acquireWorkspaceLease(db, runId, roots, { stateDir: opts.stateDir });
        } catch (err) {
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
                registry: opts.registry,
                nestingDepth: activeSubTop.nestingDepth,
                parentRetryMultiplier: activeSubTop.parentRetryMultiplier,
                pathPrefix: activeSubTop.pathPrefix,
              }).nodes.get(pending.nodeId)?.reversibility
            : desugared.nodes.get(pending.nodeId)?.reversibility);
        const disp = await dispatchSingleTool(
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
        );
        if (disp.earlyReturn) return disp.earlyReturn;
        if (pending.remainingProposals && pending.remainingProposals.length > 0) {
          for (let i = 0; i < pending.remainingProposals.length; i++) {
            const rem = pending.remainingProposals[i];
            const remDisp = await dispatchSingleTool(
              pending.nodeId,
              rem.tool,
              rem.args,
              undefined,
              pending.remainingProposals.slice(i + 1),
              activeFramesForPending,
              activeCursorForPending,
              pending.stopReasonAfterPending,
              undefined,
              fallbackRev,
            );
            if (remDisp.earlyReturn) return remDisp.earlyReturn;
          }
        }
        if (pending.stopReasonAfterPending === "completed") {
          stateMap.set("done", true);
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
          // Capture enclosing loop frame index BEFORE node.instance.execute() pushes an inner LoopNode frame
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

          const parity = verifyRegistrySnapshotParity(persisted.registrySnapshot, opts.verifierHooks, opts.registry, [
            ...pinnedUsedTools,
            ...currentEnvelope.allowedTools,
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

          const executeModelTurn = async (
            req: ModelTurnKernelRequest,
            nodeRt: SealedNodeRuntime,
          ): Promise<ModelTurnKernelOutcome> => {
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

            const preBudget = checkBudgetBeforeTurn(preTurnCursor, preTurnFrames);
            if (preBudget) return { ok: false, earlyOutcome: preBudget };

            if (!opts.modelHandler) {
              return {
                ok: false,
                earlyOutcome: failRunWithReason(
                  "execution_error",
                  `${node.kind} node '${node.id}' requires modelHandler in GraphExecutorOptions`,
                  null,
                  "missing_model_handler",
                ),
              };
            }

            let turnResp;
            while (true) {
              try {
                turnResp = await runWithInactivityTimeout(`modelHandler(${node.id})`, () =>
                  Promise.resolve(
                    opts.modelHandler!({
                      runId,
                      nodeId: node.id,
                      iteration: req.iteration ?? (frames.length > 0 ? frames[frames.length - 1].iteration : 0),
                      prompt: req.prompt,
                      state: nodeRt.readState() as Record<string, unknown>,
                      observations,
                      allowedTools: currentEnvelope.allowedTools,
                      nowMs: nodeRt.now(),
                      random: () => nodeRt.random(),
                    }),
                  ),
                );
                break;
              } catch (e) {
                if (e instanceof WatchdogTimeoutError) {
                  return {
                    ok: false,
                    earlyOutcome: handleBreakerTrigger(
                      "no_progress",
                      e.message,
                      { nodeId: node.id, reason: e.message },
                      preTurnCursor,
                      preTurnFrames,
                    ),
                  };
                }
                const msg = e instanceof Error ? e.message : String(e);
                consecutiveFailures++;
                observations.push({ kind: "model_error", nodeId: node.id, error: msg });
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
                      attempt: consecutiveFailures,
                    },
                    { actor: "kernel" },
                  ),
                );
                if (consecutiveFailures >= maxFailuresCap) {
                  return {
                    ok: false,
                    earlyOutcome: handleBreakerTrigger(
                      "repeated_failures",
                      msg,
                      { nodeId: node.id, failures: consecutiveFailures, error: msg },
                      preTurnCursor,
                      preTurnFrames,
                    ),
                  };
                }
                const retryWd = checkWatchdog(preTurnCursor, preTurnFrames);
                if (retryWd) {
                  return { ok: false, earlyOutcome: retryWd };
                }
              }
            }

            withLogWriteRetry("model.turn", () =>
              appendEvent(
                db,
                runId,
                "model.turn",
                {
                  nodeId: node.id,
                  ...(req.iteration !== undefined ? { iteration: req.iteration } : {}),
                  proposalCount: turnResp.proposals?.length ?? 0,
                  stopReason: turnResp.stopReason ?? "continue",
                  usageEstimated: turnResp.usageEstimated ?? false,
                  estimatedCostUsd: turnResp.estimatedCostUsd ?? 0,
                  ...(turnResp.rawError ? { rawError: turnResp.rawError } : {}),
                },
                {
                  actor: "model",
                  tokensIn: turnResp.tokensIn,
                  tokensOut: turnResp.tokensOut,
                  costUsd: turnResp.estimatedCostUsd,
                },
              ),
            );

            if (turnResp.rawError) {
              consecutiveFailures++;
              observations.push({ kind: "model_parse_error", error: turnResp.rawError });
              if (consecutiveFailures >= maxFailuresCap) {
                return {
                  ok: false,
                  earlyOutcome: handleBreakerTrigger(
                    "repeated_failures",
                    `malformed model turns (${consecutiveFailures}x): ${turnResp.rawError}`,
                    { nodeId: node.id, failures: consecutiveFailures, error: turnResp.rawError },
                    preTurnCursor,
                    preTurnFrames,
                  ),
                };
              }
            } else {
              const turnSig = canonicalJson({
                stopReason: turnResp.stopReason ?? "continue",
                proposals: turnResp.proposals ?? [],
                finalAnswer: turnResp.finalAnswer ?? null,
                hasSubgraph: Boolean(turnResp.emitSubgraph),
              });
              const isRepeatNoOp =
                (!turnResp.proposals || turnResp.proposals.length === 0) &&
                !turnResp.emitSubgraph &&
                turnResp.stopReason !== "completed" &&
                turnSig === lastModelTurnSig;
              if (!isRepeatNoOp) {
                lastModelTurnSig = turnSig;
                markDistinctProgress();
              }
              if (!turnResp.proposals || turnResp.proposals.length === 0) {
                consecutiveFailures = 0;
              }
            }

            if (turnResp.finalAnswer !== undefined) {
              stateMap.set("finalAnswer", turnResp.finalAnswer);
            }
            if (turnResp.stopReason === "abstain") {
              stateMap.set("abstain", true);
              return {
                ok: false,
                stopReason: "abstain",
                earlyOutcome: failRunWithReason("abstain", turnResp.finalAnswer ?? "model abstained"),
              };
            }

            if (turnResp.proposals && turnResp.proposals.length > desugared.caps.maxToolsPerTurn) {
              return {
                ok: false,
                earlyOutcome: failRunWithReason(
                  "cap_exceeded",
                  `model proposed ${turnResp.proposals.length} tools exceeding maxToolsPerTurn (${desugared.caps.maxToolsPerTurn})`,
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
                  registry: opts.registry,
                  nestingDepth: nestingDepth + 1,
                  parentRetryMultiplier: graph.maxRetryProduct,
                  pathPrefix: node.pathId,
                });
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                return {
                  ok: false,
                  earlyOutcome: failRunWithReason("cap_exceeded", msg, null, "subgraph_cap_exceeded"),
                };
              }

              const surfCheck = verifyStaticMaxSurface(req.maxSurface, subDesugared);
              if (!surfCheck.ok) {
                if (graph.tier === "auto" || desugared.tier === "auto") {
                  return {
                    ok: false,
                    earlyOutcome: failRunWithReason("amendment_rejected", surfCheck.reason),
                  };
                }
                return {
                  ok: false,
                  earlyOutcome: saveCursorAndPause(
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

            if (turnResp.proposals && turnResp.proposals.length > 0) {
              for (let i = 0; i < turnResp.proposals.length; i++) {
                const prop = turnResp.proposals[i];
                if (!prop || typeof prop.tool !== "string" || typeof prop.args !== "object" || prop.args === null) {
                  consecutiveFailures++;
                  observations.push({
                    kind: "malformed_tool_args",
                    tool: String(prop?.tool ?? "unknown"),
                    error: "tool proposal requires string tool name and object args",
                  });
                  if (consecutiveFailures >= maxFailuresCap) {
                    return {
                      ok: false,
                      earlyOutcome: handleBreakerTrigger(
                        "repeated_failures",
                        "malformed tool proposal arguments",
                        { nodeId: node.id, failures: consecutiveFailures },
                        preTurnCursor,
                        preTurnFrames,
                      ),
                    };
                  }
                  continue;
                }
                const disp = await dispatchSingleTool(
                  node.id,
                  prop.tool,
                  prop.args,
                  undefined,
                  turnResp.proposals.slice(i + 1),
                  postCursor.framesOnPause as CursorFrame[],
                  postCursor.cursorOnPause,
                  turnResp.stopReason,
                  preTurnCursor,
                  node.reversibility,
                  undefined,
                  preTurnFrames,
                );
                if (disp.earlyReturn) return { ok: false, earlyOutcome: disp.earlyReturn };
              }
            }

            if (isCompleted) {
              stateMap.set("done", true);
            }

            if (!req.isLoopInline) {
              const nextNodeInGraphObj = defaultNextInGraph ? graph.nodes.get(defaultNextInGraph) : undefined;
              const nextIsModelTurn =
                nextNodeInGraphObj !== undefined &&
                (nextNodeInGraphObj.kind === "reason" ||
                  nextNodeInGraphObj.kind === "repair" ||
                  nextNodeInGraphObj.kind === "loop");
              if (nextIsModelTurn && postCursor.cursorOnPause !== null) {
                const postBudget = checkBudgetBeforeTurn(
                  postCursor.cursorOnPause,
                  postCursor.framesOnPause as CursorFrame[],
                );
                if (postBudget) return { ok: false, earlyOutcome: postBudget };
              }
            }

            return { ok: true, stopReason: turnResp.stopReason ?? "continue" };
          };

          const rt = createSealedNodeRuntime({
            runId,
            nodeId: node.id,
            profile: graph.profile,
            tier: graph.tier,
            mode: opts.mode,
            projectRoot: opts.projectRoot,
            registryVersion: (opts.registry ?? defaultRegistry()).version,
            nowMs,
            seed,
            stateMap,
            getConstraints: () => desugared.constraints,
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
                  stateDir: opts.stateDir,
                  harnessRoot: opts.harnessRoot,
                  verifierHooks: opts.verifierHooks,
                }),
              );
              observations.push({ verifier: node.id, passed: vOut.passed, reason: vOut.reason });
              markDistinctProgress();
              return vOut;
            },
            dispatchCheckpoint: async (label, paths, reversible) => {
              const ckpt = withLogWriteRetry("createCheckpoint", () =>
                createCheckpoint(db, runId, {
                  label,
                  projectRoot: opts.projectRoot,
                  allowedRoots: opts.outsideRootPolicy?.allowedRoots,
                  paths: paths ? [...paths] : undefined,
                  reversible: reversible ?? true,
                  stateDir: opts.stateDir,
                  harnessRoot: opts.harnessRoot,
                }),
              );
              markDistinctProgress();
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

          if (node.kind === "loop") {
            const maxIter = node.spec.maxIterations ?? desugared.caps.maxLoopIterations;
            const savedIdx = frames.findLastIndex((f) => f.nodeId === node.id && f.kind === "loop");
            let loopStartIter = 0;
            let loopResumedBodyNodeId: string | null | undefined = undefined;
            if (savedIdx >= 0) {
              loopStartIter = frames[savedIdx].iteration;
              loopResumedBodyNodeId = frames[savedIdx].bodyNodeId;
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

            execInput = {
              ...execInput,
              maxIterationsCap: maxIter,
              loopStartIter,
              loopResumedBodyNodeId,
              loopHasBody: Boolean(node.desugaredBody),
              onEnterLoopIteration: (iter, frameMaxIter) => {
                if (enclosingLoopFrameIndex >= 0 && enclosingLoopFrameIndex < frames.length) {
                  frames[enclosingLoopFrameIndex].bodyNodeId = node.id;
                }
                activeLoopFrame = {
                  frameId,
                  nodeId: node.id,
                  kind: "loop",
                  iteration: iter,
                  maxIterations: frameMaxIter,
                  repairRound: 0,
                };
                frames.push(activeLoopFrame);
              },
              onExitLoopIteration: () => {
                if (activeLoopFrame && frames[frames.length - 1] === activeLoopFrame) {
                  frames.pop();
                }
                activeLoopFrame = null;
              },
              runLoopBody: async (_iter, resumedStart) => {
                if (resumedStart === null) return {};
                const startBodyNode = resumedStart ?? node.desugaredBody!.entryNodeId;
                if (startBodyNode === null) return {};
                const bodyRes = await executeGraphInstance(
                  node.desugaredBody!,
                  startBodyNode,
                  frames,
                  true,
                  nestingDepth,
                );
                return bodyRes.outcome ? { outcome: bodyRes.outcome } : {};
              },
              onGetLoopFrameCursor: (iter, _maxIter, isCompleted) =>
                buildInlineLoopPauseCursor(iter, isCompleted, iter + 1),
              onLoopContinue: async (nextIter) => {
                const { cursorOnPause, framesOnPause } = buildInlineLoopPauseCursor(nextIter, false, nextIter);
                return checkBudgetBeforeTurn(cursorOnPause, framesOnPause);
              },
              onLoopExhausted: (exhaustedMaxIter) =>
                failRunWithReason(
                  "cap_exceeded",
                  `LoopNode '${node.id}' exhausted maxIterations (${exhaustedMaxIter}) without meeting terminationCondition`,
                  null,
                  "max_iterations_exceeded",
                ),
            };
          }

          let execRes;
          try {
            execRes = await node.instance.execute(execInput, rt);
          } catch (err) {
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
              registry: opts.registry,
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
          registry: opts.registry,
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
          registry: opts.registry,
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
        singleUseAmendmentApproved = false;
        singleUseApprovalId = undefined;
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
          for (let i = 0; i < finishedSub.remainingProposals.length; i++) {
            const rem = finishedSub.remainingProposals[i];
            const remDisp = await dispatchSingleTool(
              finishedSub.nodeId,
              rem.tool,
              rem.args,
              undefined,
              finishedSub.remainingProposals.slice(i + 1),
              targetFrames,
              targetCursor,
              finishedSub.stopReasonAfterSubgraph,
              undefined,
              finishedSub.outerNodeReversibility ?? desugared.nodes.get(finishedSub.nodeId)?.reversibility,
            );
            if (remDisp.earlyReturn) return remDisp.earlyReturn;
          }
        }
        if (finishedSub.stopReasonAfterSubgraph === "completed") {
          stateMap.set("done", true);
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
    releaseActiveLeaseSafe();
    if (opts.stateDir) {
      releaseRunProcessLock(opts.stateDir, runId);
    }
  }
}
