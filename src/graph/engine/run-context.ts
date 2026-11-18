import type { SqlDb as Database } from "../../core/sqlite.ts";
import type { AcquiredWorkspaceLease } from "../../core/lease.ts";
import type { TranscriptEntry, TranscriptItem } from "../../core/transcript.ts";
import type { GovernorLevel } from "../../context/governor.ts";
import type { Usage } from "../../context/measure.ts";
import type { PlanEnvelope } from "../../gateway/gateway.ts";
import type { DesugaredGraph } from "../desugar.ts";
import { boundObservations } from "./observations.ts";
import type { CursorFrame, GraphExecutorOptions, PersistedGraphState, SubgraphStackFrame } from "./types.ts";

export const cloneFramesList = (list: CursorFrame[]): CursorFrame[] => list.map((f) => ({ ...f }));

export const cloneSubStackFrame = (s: SubgraphStackFrame): SubgraphStackFrame => ({
  ...s,
  frames: cloneFramesList(s.frames),
  parentFrames: cloneFramesList(s.parentFrames),
});

export interface ResumeContext {
  humanApprovalId?: string;
  amendmentApproved?: boolean;
  askAnswer?: unknown;
  heldLease?: AcquiredWorkspaceLease | null;
  /** The caller already holds the run process lock; executeFromState still releases it. */
  runLockHeld?: boolean;
}

export class RunContext {
  readonly db: Database;
  readonly desugared: DesugaredGraph;
  readonly persisted: PersistedGraphState;
  readonly opts: GraphExecutorOptions;
  readonly pinnedUsedTools: ReadonlySet<string>;
  readonly runId: string;
  readonly stateMap: Map<string, unknown>;
  readonly observations: unknown[];
  readonly trackedPaths: Set<string>;
  readonly callHistory: { sig: string; resultHash: string }[];
  readonly repairCounts: Map<string, number>;
  readonly activeSubgraphs: SubgraphStackFrame[];
  readonly repeatedWarnCap: number;
  readonly repeatedPauseCap: number;
  readonly maxFailuresCap: number;
  readonly watchdogMs: number;
  consecutiveFailures: number;
  currentEnvelope: PlanEnvelope;
  singleUseApprovalId: string | undefined;
  singleUseAmendmentApproved: boolean;
  singleUseAskAnswer: unknown;
  lastProgressAtMs: number;
  lastModelTurnSig: string | null = null;
  activeLease: AcquiredWorkspaceLease | null;
  transcript: TranscriptItem[] | null = null;
  prefix: { ref: string; bytes: string; stored: boolean } | null = null;
  sessionId: string | null = null;
  usageMark: { usage: Usage; atLength: number } | null = null;
  governorFired: GovernorLevel | null = null;
  governorPending: GovernorLevel = 0;
  stepEnded = false;
  pendingNotes: TranscriptEntry[] = [];

  constructor(
    db: Database,
    desugared: DesugaredGraph,
    persisted: PersistedGraphState,
    opts: GraphExecutorOptions,
    resumeCtx: ResumeContext,
    pinnedUsedTools: ReadonlySet<string>,
    startedAtMs: number,
  ) {
    this.db = db;
    this.desugared = desugared;
    this.persisted = persisted;
    this.opts = opts;
    this.pinnedUsedTools = pinnedUsedTools;
    this.runId = persisted.runId;
    this.stateMap = new Map<string, unknown>(persisted.cursor.stateEntries);
    this.observations = boundObservations(persisted.cursor.observations);
    this.trackedPaths = new Set<string>(persisted.cursor.trackedPaths);
    this.callHistory = [...persisted.cursor.callHistory];
    this.repairCounts = new Map<string, number>(persisted.cursor.repairCounts);
    this.consecutiveFailures = persisted.cursor.consecutiveFailures;
    this.currentEnvelope = persisted.planEnvelope;
    this.singleUseApprovalId = resumeCtx.humanApprovalId;
    this.singleUseAmendmentApproved = Boolean(resumeCtx.amendmentApproved);
    this.singleUseAskAnswer = resumeCtx.askAnswer;
    this.activeSubgraphs = (persisted.cursor.subgraphStack ?? []).map(cloneSubStackFrame);
    this.repeatedWarnCap = opts.repeatedCallWarn ?? 3;
    this.repeatedPauseCap = opts.repeatedCallPause ?? 5;
    this.maxFailuresCap = opts.maxConsecutiveFailures ?? 5;
    this.watchdogMs = opts.inactivityWatchdogMs ?? 60_000;
    this.lastProgressAtMs = startedAtMs;
    this.activeLease = resumeCtx.heldLease ?? null;
  }
}

export function bindRc<A extends unknown[], R>(rc: RunContext, f: (rc: RunContext, ...a: A) => R): (...a: A) => R {
  return (...a: A) => f(rc, ...a);
}
