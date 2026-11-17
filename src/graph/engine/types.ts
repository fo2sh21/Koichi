import type { ResetBudgetWindowOptions, LogEvent } from "../../core/event-log.ts";
import type { Mode, OutsideRootPolicy, PlanEnvelope } from "../../gateway/gateway.ts";
import type { EffectClass, Reversibility } from "../../tools/contracts.ts";
import type { ToolRegistry } from "../../tools/registry.ts";
import type { RegistrySnapshot } from "../desugar.ts";
import type { GraphManifestSpec, ModelToolProposal, ModelTurnHandler } from "../nodes.ts";
import type { HostVerifierFn } from "../verifier.ts";

export interface CursorFrame {
  frameId: string;
  nodeId: string;
  // Absent on frames written before M0.4: those match by nodeId, which nested loops can share.
  pathId?: string;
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
  // Absent on blobs written before M0.4; read as 1.
  v?: 1;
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
  /** Without it a run that pauses can never be resumed (no plan.state is saved), and no run lock is taken (#19, M1). */
  stateDir?: string;
  harnessRoot?: string;
  modelHandler?: ModelTurnHandler;
  verifierHooks?: ReadonlyMap<string, HostVerifierFn>;
  repeatedCallWarn?: number;
  repeatedCallPause?: number;
  maxConsecutiveFailures?: number;
  inactivityWatchdogMs?: number;
  beforeToolResultCommit?: (info: { tool: string; approvedEventId: number; proposalId: number }) => void | Promise<void>;
  registry?: ToolRegistry;
}

export interface ResumeGraphOptions extends Omit<GraphExecutorOptions, "approvePlan"> {
  approvePlan?: boolean;
  approveAmendment?: boolean;
  humanApprovalId?: string;
  answer?: unknown;
  ackDrift?: boolean;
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
  registryChanged?: string[];
  maintenanceReadOnly?: boolean;
  unverifiedEventIds?: number[];
  state: Record<string, unknown>;
  events: LogEvent[];
}
