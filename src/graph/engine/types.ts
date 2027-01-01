import type { HoldAsk } from "./dispatch-hold.ts";
import type { OutsideApproverLike, OutsideItemRef } from "./outside-open-ask.ts";
import type { AttachmentPart } from "../../context/attachments.ts";
import type { Caller } from "../../core/caller.ts";
import type { DialectProfile } from "../../providers/profiles.ts";
import type { QuotaGate } from "../../providers/quota-types.ts";
import type { TodoItem } from "../../tools/todo.ts";
import type { Provider } from "../../providers/types.ts";
import type { ResetBudgetWindowOptions, LogEvent } from "../../core/event-log.ts";
import type { Mode, OutsideRootPolicy, PlanEnvelope } from "../../gateway/gateway.ts";
import type { ProjectGrants } from "../../gateway/policy.ts";
import type { GrantRecord } from "../../gateway/grants.ts";
import type { MergedPermissions } from "../../gateway/permissions/config.ts";
import type { ReviewerConfig } from "../../gateway/review/index.ts";
import type { SkillsConfig } from "../../config/operator.ts";
import type { EffectiveCodeGraph } from "../../config/code-graph-config.ts";
import type { GuideSet } from "../../guides/service.ts";
import type { EngineHooks } from "./hook-guard.ts";
import type { EngineLsp } from "../../runtime/lsp-home.ts";
import type { McpSet } from "../../mcp/types.ts";
import type { SkillOpenWho, SkillSet } from "../../skills/skill-set.ts";
import type { EffectClass, Reversibility } from "../../tools/contracts.ts";
import type { ToolRegistry } from "../../tools/registry.ts";
import type { RegistrySnapshot } from "../desugar.ts";
import type { GraphManifestSpec, ModelToolProposal } from "../nodes.ts";
import type { HostVerifierFn } from "../verifier.ts";

export interface CursorFrame {
  frameId: string;
  nodeId: string;
  // Absent on older frames: those match by nodeId, which nested loops can share.
  pathId?: string;
  kind: string;
  iteration: number;
  maxIterations?: number;
  repairRound: number;
  bodyNodeId?: string | null;
  completed?: boolean;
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
  toolCallId?: string;
  reviewReason?: string;
  caller?: Caller;
  outsideItem?: OutsideItemRef;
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
  // Absent on older blobs; read as 1. A v1 state has no transcript and is seeded on resume.
  v?: 1 | 2;
  // Absent on older blobs; read as 1.
  desugarVersion?: number;
  runId: string;
  manifest: GraphManifestSpec;
  registrySnapshot: RegistrySnapshot;
  /** The pinned request prefix: every request and every resume reads it, nothing rebuilds it from code. */
  prefixRef?: string;
  /** Sent as the profile's session header; pinned so a resume keeps the provider's cache routing. */
  sessionId?: string;
  planEnvelope: PlanEnvelope;
  /** Absent on older blobs; read as an empty set. */
  readSet?: Record<string, string>;
  /** Absolute paths the model changed; absent on older blobs, read as empty. */
  modelWritten?: string[];
  /** Run todo list; absent on older blobs, read as empty. */
  todo?: TodoItem[];
  /** Requested but not yet swapped-in toolsets; absent on older blobs, read as empty. */
  pendingToolsets?: string[];
  /** Swapped-in toolsets; absent on older blobs, read as empty. */
  activeToolsets?: string[];
  /** Who wrote each piece of the entry prompt; kept across pauses so agent text stays marked on resume. */
  promptParts?: PromptPart[];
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

export interface RunAttachment {
  part: AttachmentPart;
  content: Buffer;
}

export type PromptOrigin = "human" | "agent";

export interface PromptPart {
  text: string;
  origin: PromptOrigin;
  program?: string;
}

export interface GraphExecutorOptions {
  mode: Mode;
  projectRoot: string;
  outsideRootPolicy?: OutsideRootPolicy;
  alwaysAllow?: boolean;
  seedGrants?: readonly GrantRecord[];
  approvePlan?: boolean;
  maxSteps?: number;
  maxTokens?: number;
  maxCostUsd?: number;
  notifyOnly?: boolean;
  quota?: QuotaGate;
  /** Without it a run that pauses can never be resumed (no plan.state is saved), and no run lock is taken. */
  stateDir?: string;
  harnessRoot?: string;
  provider?: Provider;
  profile?: DialectProfile;
  model?: string;
  attachments?: readonly RunAttachment[];
  scratchDir?: string;
  /** Merged operator config instructions; pinned into the prefix at run start, so later edits never reach a running run. */
  operatorInstructions?: string;
  /** Operator config tools.outputBudget in chars; scaled by the profile's effectiveWindow per call. */
  toolsOutputBudget?: number;
  approvalsAllow?: readonly string[];
  projectGrants?: ProjectGrants;
  /** Merged permissions table (global user layer + approved project policy); read by check() at every gate. */
  permissions?: MergedPermissions;
  random?: () => number;
  verifierHooks?: ReadonlyMap<string, HostVerifierFn>;
  repeatedCallWarn?: number;
  repeatedCallPause?: number;
  maxConsecutiveFailures?: number;
  inactivityWatchdogMs?: number;
  beforeToolResultCommit?: (info: { tool: string; approvedEventId: number; proposalId: number }) => void | Promise<void>;
  registry?: ToolRegistry;
  /** Continue a session turn from a previous run: seed transcript, read set, compaction marker and tool pin. */
  handover?: { fromRunId: string; untilSeq?: number; note?: string };
  turnCheckpoint?: boolean;
  gistCheck?: boolean;
  /** Enforce the read-before-write rule for manifest-declared act/retrieve tool calls too; by default only model-proposed calls see the read set. */
  enforceReadSet?: boolean;
  /** Extra read-set entries for this run only; never handed over to later turns. */
  seedReadSet?: Record<string, string>;
  /** Compact once at the start of this run, even when the governor would stay quiet. Consumed by the first govern check. */
  forceCompaction?: boolean;
  /** Who wrote each piece of the prompt; an agent's pieces never become user rules. Absent means all human. */
  promptParts?: readonly PromptPart[];
  signal?: AbortSignal;
  /** Connected program that stopped the active turn, if any. */
  stoppedByProgram?: () => string | undefined;
  /** Waits between tries for the project lease under fewerStops. Absent means the built-in gaps. */
  leaseRetryGapsMs?: readonly number[];
  onDelta?: (delta: ModelDelta) => void;
  smart?: boolean;
  envelopeDefersToTable?: boolean;
  sessionId?: string;
  reviewer?: ReviewerConfig;
  /** Says whether an ask may wait for the person while the run goes on. Absent means every ask pauses the run. */
  holdAsks?: (ask: HoldAsk) => boolean;
  /** A one-call run that carries out a held call. Without an approval the call is judged again. */
  heldReplay?: { approvalId?: string; amendment?: boolean };
  /** Absent means off: no index is opened, no repo map, read_file unchanged. */
  codeGraph?: EffectiveCodeGraph;
  /** Session SkillSet service; absent means skills are not wired into this run. */
  skills?: SkillSet;
  /** Session GuideSet service; absent means guides are not wired into this run. */
  guides?: GuideSet;
  /** Session McpSet service; absent means no servers are wired into this run. */
  mcp?: McpSet;
  /** Session hooks handle; absent means no hooks run and no hook events are logged. */
  hooks?: EngineHooks;
  /** Language server handle; absent means no diagnostics are requested. */
  lsp?: EngineLsp;
  /** User-layer skill check model overrides. */
  skillChecks?: SkillsConfig;
  /** A skill the user explicitly called by name; delivered right after the user's text. */
  skillCall?: { name: string; args?: string };
  /** True for interactive attended runs that may run turn-start skill checks. */
  attended?: boolean;
}

export interface ModelDelta {
  nodeId: string;
  stream: "text" | "reasoning" | "tool_output";
  chunk: string;
}

export interface ResumeGraphOptions extends Omit<GraphExecutorOptions, "approvePlan"> {
  approvePlan?: boolean;
  approveAmendment?: boolean;
  humanApprovalId?: string;
  answer?: unknown;
  /** Who wrote `answer`; an agent's answer never becomes a user rule. */
  answerOrigin?: PromptOrigin;
  ackDrift?: boolean;
  ackRegistryChange?: boolean;
  rejectUnverified?: boolean;
  budgetGrant?: ResetBudgetWindowOptions;
  /** Deny the pending tool-approval ask instead of approving it; records grant.denied for the pending call. */
  denyAsk?: boolean;
  denyReason?: string;
  denyHuman?: boolean;
  /** Persist a run-scoped grant for the pending call before resuming with the approval. */
  grantScope?: "run";
  onRunGrant?: (grant: GrantRecord) => void;
  /** Approver identity for resuming a paused outside-item (`skill` / `guide`) approval ask. */
  outsideApprover?: OutsideApproverLike;
  /** Connected program that answered or approved this resume. */
  program?: string;
}

export interface GraphRunOutcome {
  runId: string;
  status: "succeeded" | "failed" | "paused" | "cancelled" | "timed_out" | "interrupted" | "done_unverified";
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

/** Executor options after the run entry has settled which registry the run uses. */
export type ResolvedExecutorOptions = GraphExecutorOptions & { registry: ToolRegistry };
export type ResolvedResumeOptions = ResumeGraphOptions & { registry: ToolRegistry };
