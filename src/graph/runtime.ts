import { deepFreeze } from "../executor/executor.ts";
import type { ConstraintSpec } from "../gateway/gateway.ts";
import { isValidIdentifier, type GraphManifestSpec, type StaticMaxSurface, type VerifierCheckSpec } from "./nodes.ts";

export interface ToolDispatchResult {
  ok: boolean;
  output?: unknown;
  error?: string;
  eventId?: number;
  denied?: boolean;
  paused?: boolean;
  pauseReason?: string;
  earlyOutcome?: unknown;
}

export interface ModelTurnKernelRequest {
  nodeId: string;
  kind: "reason" | "repair" | "loop";
  prompt?: string;
  iteration?: number;
  maxSurface?: StaticMaxSurface;
  nextCursorNodeId?: string | null;
  isLoopInline?: boolean;
  getLoopFrameCursor?: (isCompleted: boolean) => { cursorOnPause: string | null; framesOnPause: unknown[] };
  willContinueAfterTurn?: () => boolean;
}

export interface ModelTurnKernelOutcome {
  ok: boolean;
  stopReason?: "completed" | "abstain" | "continue";
  earlyOutcome?: unknown;
}

export interface VerifyKernelOutcome {
  passed: boolean;
  reason: string;
  eventId?: number;
  earlyOutcome?: unknown;
}

export interface CheckpointKernelOutcome {
  checkpointId: number;
  eventId?: number;
  worldFingerprint?: string;
  earlyOutcome?: unknown;
}

export interface AskKernelOutcome {
  earlyOutcome?: unknown;
  answer?: unknown;
}

export interface StopKernelOutcome {
  earlyOutcome?: unknown;
}

export interface SealedNodeRuntime {
  readonly runId: string;
  readonly nodeId: string;
  readonly profile: "coding" | "file-research" | "desktop" | "tester";
  readonly tier: "direct" | "plan" | "auto";
  readonly mode: "plan" | "build";
  readonly projectRoot: string;
  readonly registryVersion: string;
  now(): number;
  random(): number;
  readState(): Readonly<Record<string, unknown>>;
  setState(key: string, value: unknown): void;
  activeConstraints(): readonly Readonly<ConstraintSpec>[];
  proposeTool(tool: string, args: unknown): Promise<ToolDispatchResult>;
  proposeModelTurn(req: ModelTurnKernelRequest): Promise<ModelTurnKernelOutcome>;
  verify(spec: VerifierCheckSpec): Promise<VerifyKernelOutcome>;
  checkpoint(label: string, paths?: readonly string[], reversible?: boolean): Promise<CheckpointKernelOutcome>;
  ask(question: string, nextCursorNodeId?: string | null): Promise<AskKernelOutcome>;
  stop(disposition: "succeeded" | "abstain" | "failed", summary?: string): Promise<StopKernelOutcome>;
  spawn(spec: unknown): Promise<never>;
  merge(spec: unknown): Promise<never>;
}

// Mulberry32 deterministic PRNG seeded from node.entered seed
export function createDeterministicPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface CreateNodeRuntimeDeps {
  runId: string;
  nodeId: string;
  profile?: "coding" | "file-research" | "desktop" | "tester";
  tier?: "direct" | "plan" | "auto";
  mode?: "plan" | "build";
  projectRoot?: string;
  registryVersion?: string;
  nowMs: number;
  seed: number;
  stateMap: Map<string, unknown>;
  getConstraints: () => readonly ConstraintSpec[];
  dispatchTool: (tool: string, frozenArgs: unknown) => Promise<ToolDispatchResult>;
  dispatchModelTurn?: (req: ModelTurnKernelRequest, rt: SealedNodeRuntime) => Promise<ModelTurnKernelOutcome>;
  dispatchVerify?: (spec: VerifierCheckSpec) => Promise<VerifyKernelOutcome>;
  dispatchCheckpoint?: (label: string, paths?: readonly string[], reversible?: boolean) => Promise<CheckpointKernelOutcome>;
  dispatchAsk?: (question: string, nextCursorNodeId?: string | null) => Promise<AskKernelOutcome>;
  dispatchStop?: (disposition: "succeeded" | "abstain" | "failed", summary?: string) => Promise<StopKernelOutcome>;
}

export function createSealedNodeRuntime(deps: CreateNodeRuntimeDeps): SealedNodeRuntime {
  const prng = createDeterministicPrng(deps.seed);
  const currentNowMs = deps.nowMs;
  const profile = deps.profile ?? "coding";
  const tier = deps.tier ?? "direct";
  const mode = deps.mode ?? "build";
  const projectRoot = deps.projectRoot ?? "";
  const registryVersion = deps.registryVersion ?? "1.0.0";

  const runtime: SealedNodeRuntime = {
    get runId() {
      return deps.runId;
    },
    get nodeId() {
      return deps.nodeId;
    },
    get profile() {
      return profile;
    },
    get tier() {
      return tier;
    },
    get mode() {
      return mode;
    },
    get projectRoot() {
      return projectRoot;
    },
    get registryVersion() {
      return registryVersion;
    },
    now(): number {
      return currentNowMs;
    },
    random(): number {
      return prng();
    },
    readState(): Readonly<Record<string, unknown>> {
      const obj: Record<string, unknown> = Object.create(null);
      for (const [k, v] of deps.stateMap.entries()) {
        obj[k] = v;
      }
      return deepFreeze(structuredClone(obj));
    },
    setState(key: string, value: unknown): void {
      if (!isValidIdentifier(key)) {
        throw new Error(`illegal state key: ${String(key)}`);
      }
      deps.stateMap.set(key, deepFreeze(structuredClone(value)));
    },
    activeConstraints(): readonly Readonly<ConstraintSpec>[] {
      return deepFreeze(structuredClone(deps.getConstraints()));
    },
    async proposeTool(tool: string, args: unknown): Promise<ToolDispatchResult> {
      // Freeze and clone IMMEDIATELY upon entry before any async boundary or check to defeat getter-bombs and mutation races.
      const frozenArgs = deepFreeze(structuredClone(args));
      return deps.dispatchTool(tool, frozenArgs);
    },
    async proposeModelTurn(req: ModelTurnKernelRequest): Promise<ModelTurnKernelOutcome> {
      if (!deps.dispatchModelTurn) {
        throw new Error("SealedNodeRuntime: proposeModelTurn is not wired in standalone runtime");
      }
      return deps.dispatchModelTurn(req, frozenRuntime);
    },
    async verify(spec: VerifierCheckSpec): Promise<VerifyKernelOutcome> {
      if (!deps.dispatchVerify) {
        throw new Error("SealedNodeRuntime: verify is not wired in standalone runtime");
      }
      return deps.dispatchVerify(deepFreeze(structuredClone(spec)));
    },
    async checkpoint(label: string, paths?: readonly string[], reversible?: boolean): Promise<CheckpointKernelOutcome> {
      if (!deps.dispatchCheckpoint) {
        throw new Error("SealedNodeRuntime: checkpoint is not wired in standalone runtime");
      }
      return deps.dispatchCheckpoint(label, paths ? [...paths] : undefined, reversible);
    },
    async ask(question: string, nextCursorNodeId?: string | null): Promise<AskKernelOutcome> {
      if (!deps.dispatchAsk) {
        return { earlyOutcome: { status: "paused", pauseReason: "awaiting-ask", question } };
      }
      return deps.dispatchAsk(question, nextCursorNodeId);
    },
    async stop(disposition: "succeeded" | "abstain" | "failed", summary?: string): Promise<StopKernelOutcome> {
      if (!deps.dispatchStop) {
        return { earlyOutcome: { status: disposition === "succeeded" ? "succeeded" : "failed", summary } };
      }
      return deps.dispatchStop(disposition, summary);
    },
    async spawn(_spec: unknown): Promise<never> {
      throw new Error("SpawnNode/runtime.spawn is not supported in Phase 2 (arrives in Phase 3)");
    },
    async merge(_spec: unknown): Promise<never> {
      throw new Error("MergeNode/runtime.merge is not supported in Phase 2 (arrives in Phase 3)");
    },
  };

  const frozenRuntime = Object.freeze(runtime);
  return frozenRuntime;
}
