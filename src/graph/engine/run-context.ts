import { withEntryRegistry } from "./entry-registry.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import type { Caller } from "../../core/caller.ts";
import type { AcquiredWorkspaceLease } from "../../core/lease.ts";
import type { TranscriptEntry, TranscriptItem } from "../../core/transcript.ts";
import type { GovernorLevel } from "../../context/governor.ts";
import type { Usage } from "../../context/measure.ts";
import type { PlanEnvelope } from "../../gateway/gateway.ts";
import type { DesugaredGraph } from "../desugar.ts";
import type { GraphNodeSpec } from "../nodes.ts";
import { boundObservations } from "./observations.ts";
import type { ToolDef } from "../../tools/contracts.ts";
import { activeRegistry } from "../../tools/toolsets.ts";
import type { ToolRegistry } from "../../tools/registry.ts";
import { withMcpHidden } from "./mcp-registry.ts";
import type { TodoItem } from "../../tools/todo.ts";
import type { CursorFrame, GraphExecutorOptions, ResolvedExecutorOptions, PersistedGraphState, PromptOrigin, SubgraphStackFrame } from "./types.ts";
import type { SeenReads } from "../../tools/seen-reads.ts";
import type { RelevanceHit } from "../../context/ledger/relevance.ts";
import type { OutsideApproverLike } from "./outside-open-ask.ts";

export const cloneFramesList = (list: CursorFrame[]): CursorFrame[] => list.map((f) => ({ ...f }));

export const cloneSubStackFrame = (s: SubgraphStackFrame): SubgraphStackFrame => ({
  ...s,
  frames: cloneFramesList(s.frames),
  parentFrames: cloneFramesList(s.parentFrames),
});

export function markInnermostLoopCompleted(frames: CursorFrame[]): void {
  for (let i = frames.length - 1; i >= 0; i--) {
    if (frames[i].kind === "loop") {
      frames[i].completed = true;
      return;
    }
  }
}

// An inline loop turn that completed has already exited (its frame is popped before the pause): mark nothing.
export function isLoopNodeSpec(nodes: readonly GraphNodeSpec[] | undefined, id: string): boolean {
  for (const n of nodes ?? []) {
    if (n.id === id) return n.kind === "loop";
    if (n.kind === "loop" && isLoopNodeSpec(n.bodyNodes, id)) return true;
  }
  return false;
}

const hasAnyCompletedFlag = (frames: readonly CursorFrame[]): boolean =>
  frames.some((f) => f.kind === "loop" && typeof f.completed === "boolean");

export function normalizeLegacyDoneFrames(cursor: PersistedGraphState["cursor"]): void {
  let done = false;
  for (const [k, v] of cursor.stateEntries) {
    if (k === "done") done = v === true;
  }
  if (!done) return;
  if (hasAnyCompletedFlag(cursor.frames)) return;
  const stack = cursor.subgraphStack ?? [];
  for (const s of stack) {
    if (hasAnyCompletedFlag(s.frames) || hasAnyCompletedFlag(s.parentFrames)) return;
  }
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].frames.some((f) => f.kind === "loop")) {
      markInnermostLoopCompleted(stack[i].frames);
      return;
    }
    if (stack[i].parentFrames.some((f) => f.kind === "loop")) {
      markInnermostLoopCompleted(stack[i].parentFrames);
      markInnermostLoopCompleted(i === 0 ? cursor.frames : stack[i - 1].frames);
      return;
    }
  }
  markInnermostLoopCompleted(cursor.frames);
}

export function stampUncompletedFramesIfDone(
  topFrames: CursorFrame[],
  subgraphStack: SubgraphStackFrame[] | undefined,
  done: boolean,
): { topFrames: CursorFrame[]; subgraphStack?: SubgraphStackFrame[] } {
  if (!done) return { topFrames, ...(subgraphStack ? { subgraphStack } : {}) };
  const all = [topFrames, ...(subgraphStack ?? []).flatMap((s) => [s.frames, s.parentFrames])];
  if (all.some(hasAnyCompletedFlag)) return { topFrames, ...(subgraphStack ? { subgraphStack } : {}) };
  const stamp = (list: CursorFrame[]): CursorFrame[] => {
    const out = cloneFramesList(list);
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i].kind === "loop") {
        out[i].completed = false;
        break;
      }
    }
    return out;
  };
  if (subgraphStack && subgraphStack.length > 0) {
    const nextStack = subgraphStack.map(cloneSubStackFrame);
    for (let i = nextStack.length - 1; i >= 0; i--) {
      if (nextStack[i].frames.some((f) => f.kind === "loop")) {
        nextStack[i].frames = stamp(nextStack[i].frames);
        return { topFrames, subgraphStack: nextStack };
      }
      if (nextStack[i].parentFrames.some((f) => f.kind === "loop")) {
        nextStack[i].parentFrames = stamp(nextStack[i].parentFrames);
        const nextTop = i === 0 ? stamp(topFrames) : topFrames;
        if (i > 0) nextStack[i - 1].frames = stamp(nextStack[i - 1].frames);
        return { topFrames: nextTop, subgraphStack: nextStack };
      }
    }
  }
  return { topFrames: stamp(topFrames), ...(subgraphStack ? { subgraphStack } : {}) };
}

export interface ResumeContext {
  humanApprovalId?: string;
  amendmentApproved?: boolean;
  askAnswer?: unknown;
  answerOrigin?: PromptOrigin;
  program?: string;
  denyNote?: string;
  heldLease?: AcquiredWorkspaceLease | null;
  /** Told to the agent before its first turn after the resume. */
  notes?: readonly string[];
  /** The caller already holds the run process lock; executeFromState still releases it. */
  runLockHeld?: boolean;
  outsideApprover?: OutsideApproverLike;
  outsideShownHash?: string;
}

export class RunContext {
  readonly db: Database;
  readonly desugared: DesugaredGraph;
  readonly persisted: PersistedGraphState;
  readonly opts: ResolvedExecutorOptions;
  readonly mcpShownInFull: readonly ToolDef[];
  readonly pinnedUsedTools: ReadonlySet<string>;
  readonly runId: string;
  readonly stateMap: Map<string, unknown>;
  readonly observations: unknown[];
  readonly trackedPaths: Set<string>;
  readonly readSet: Record<string, string>;
  readonly seenReads: SeenReads = new Map();
  readonly modelWritten: Set<string>;
  todo: TodoItem[];
  pendingToolsets: string[];
  activeToolsets: string[];
  readonly callHistory: { sig: string; resultHash: string }[];
  readonly repairCounts: Map<string, number>;
  readonly activeSubgraphs: SubgraphStackFrame[];
  readonly jcsCache = new WeakMap<object, string>();
  readonly repeatedWarnCap: number;
  readonly repeatedPauseCap: number;
  readonly maxFailuresCap: number;
  readonly watchdogMs: number;
  consecutiveFailures: number;
  currentEnvelope: PlanEnvelope;
  singleUseApprovalId: string | undefined;
  singleUseAmendmentApproved: boolean;
  singleUseOutsideApprover: OutsideApproverLike | undefined;
  singleUseOutsideHash: string | undefined;
  singleUseAskAnswer: unknown;
  readonly answerOrigin: PromptOrigin;
  readonly program: string | undefined;
  singleUseDenyNote: string | undefined;
  currentCaller?: Caller;
  lastProgressAtMs: number;
  lastStreamAtMs = 0;
  stallRetryUsed = false;
  lastModelTurnSig: string | null = null;
  activeLease: AcquiredWorkspaceLease | null;
  transcript: TranscriptItem[] | null = null;
  stripThinkingBefore: number | null = null;
  prefix: { ref: string; bytes: string; stored: boolean } | null = null;
  sessionId: string | null = null;
  usageMark: { usage: Usage; atLength: number } | null = null;
  governorFired: GovernorLevel | null = null;
  governorPending: GovernorLevel = 0;
  emptyCompactionMark: number | null = null;
  stepEnded = false;
  pendingNotes: TranscriptEntry[] = [];
  pendingRelevance: RelevanceHit[] = [];
  quotaTurnsSinceRead = 0;
  quotaFirstTurnSeen = false;
  readonly quotaStoppedSources = new Set<string>();
  quotaReadNext = false;
  lastBillingSource: string | null = null;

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
    this.opts = withEntryRegistry(opts);
    this.mcpShownInFull = opts.mcp ? Object.freeze([...opts.mcp.shownInFull()]) : [];
    this.pinnedUsedTools = pinnedUsedTools;
    this.runId = persisted.runId;
    this.stateMap = new Map<string, unknown>(persisted.cursor.stateEntries);
    this.observations = boundObservations(persisted.cursor.observations);
    this.trackedPaths = new Set<string>(persisted.cursor.trackedPaths);
    this.readSet = { ...(persisted.readSet ?? {}) };
    this.modelWritten = new Set(persisted.modelWritten ?? []);
    this.todo = [...(persisted.todo ?? [])];
    this.pendingToolsets = [...(persisted.pendingToolsets ?? [])];
    this.activeToolsets = [...(persisted.activeToolsets ?? [])];
    this.callHistory = [...persisted.cursor.callHistory];
    this.repairCounts = new Map<string, number>(persisted.cursor.repairCounts);
    this.consecutiveFailures = persisted.cursor.consecutiveFailures;
    this.currentEnvelope = persisted.planEnvelope;
    this.singleUseApprovalId = resumeCtx.humanApprovalId ?? opts.heldReplay?.approvalId;
    this.singleUseAmendmentApproved = Boolean(resumeCtx.amendmentApproved ?? opts.heldReplay?.amendment);
    this.singleUseOutsideApprover = resumeCtx.outsideApprover;
    this.singleUseOutsideHash = resumeCtx.outsideShownHash;
    this.singleUseAskAnswer = resumeCtx.askAnswer;
    this.answerOrigin = resumeCtx.answerOrigin ?? "human";
    this.program = resumeCtx.program;
    this.singleUseDenyNote = resumeCtx.denyNote;
    for (const text of resumeCtx.notes ?? []) this.pendingNotes.push({ source: "harness", item: { kind: "note", text } });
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

export function rcRegistry(rc: RunContext): ToolRegistry {
  return withMcpHidden(activeRegistry(rc.opts.registry, rc.activeToolsets), rc.opts.mcp);
}
