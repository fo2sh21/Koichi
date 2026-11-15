import type { EffectClass, Reversibility } from "../tools/contracts.ts";
import type { ConstraintSpec, PlanEnvelope } from "../gateway/gateway.ts";
import type { SealedNodeRuntime } from "./runtime.ts";

export type NodeKind =
  | "retrieve"
  | "reason"
  | "act"
  | "verify"
  | "repair"
  | "ask"
  | "checkpoint"
  | "loop"
  | "condition"
  | "stop"
  | "spawn"
  | "merge";

export interface SourceSpan {
  file?: string;
  line?: number;
  column?: number;
  path?: string;
}

export interface StaticMaxSurface {
  maxNodes: number;
  maxEdges: number;
  maxDepth: number;
  allowedTools: readonly string[];
  maxEffectClass: EffectClass;
  allowOutsideRoot?: boolean;
}

export interface CompensateActionSpec {
  description: string;
  tool?: string;
  args?: Record<string, unknown>;
}

export interface NodeExecutionResult<TOut = unknown> {
  output?: TOut;
  edgeSelector?: "always" | "true" | "false" | "pass" | "fail";
  outcome?: unknown;
}

export interface NodeExecutionContextInput {
  nextCursorNodeId?: string | null;
  maxIterationsCap?: number;
  loopStartIter?: number;
  loopResumedBodyNodeId?: string | null;
  loopHasBody?: boolean;
  onEnterLoopIteration?: (iter: number, maxIter: number) => void;
  onExitLoopIteration?: () => void;
  runLoopBody?: (iter: number, resumedBodyNodeId: string | null | undefined) => Promise<{ outcome?: unknown }>;
  onLoopContinue?: (nextIter: number) => Promise<unknown | null> | unknown | null;
  onLoopExhausted?: (maxIter: number) => unknown;
  onGetLoopFrameCursor?: (iter: number, maxIter: number, isCompleted: boolean) => { cursorOnPause: string | null; framesOnPause: unknown[] };
}

/** Canonical base class implemented by all 12 graph node primitives executing through SealedNodeRuntime. */
export abstract class BaseNode<TIn = NodeExecutionContextInput, TOut = NodeExecutionResult> {
  abstract readonly id: string;
  abstract readonly kind: NodeKind;
  readonly declaredEffectClass: EffectClass;
  readonly reversibility: Reversibility;
  readonly compensate?: CompensateActionSpec;
  readonly maxSurface?: StaticMaxSurface;
  readonly sourceSpan?: SourceSpan;
  readonly spec: GraphNodeSpec;

  protected constructor(spec: GraphNodeSpec, defaultEffectClass: EffectClass = "read") {
    this.spec = spec;
    this.declaredEffectClass = spec.declaredEffectClass ?? defaultEffectClass;
    this.reversibility = spec.reversibility ?? "reversible";
    this.compensate = spec.compensate;
    this.maxSurface = spec.maxSurface;
    this.sourceSpan = spec.sourceSpan;
  }

  abstract execute(input: TIn, rt: SealedNodeRuntime): Promise<TOut> | TOut;
}

export class RetrieveNode extends BaseNode<NodeExecutionContextInput, NodeExecutionResult> {
  readonly id: string;
  readonly kind = "retrieve" as const;

  constructor(spec: GraphNodeSpec) {
    super(spec, "read");
    this.id = spec.id;
  }

  async execute(_input: NodeExecutionContextInput, rt: SealedNodeRuntime): Promise<NodeExecutionResult> {
    if (!this.spec.tool) {
      throw new Error(`RetrieveNode '${this.id}' requires spec.tool`);
    }
    const res = await rt.proposeTool(this.spec.tool, this.spec.args ?? {});
    return {
      output: res,
      ...(res.earlyOutcome !== undefined ? { outcome: res.earlyOutcome } : {}),
    };
  }
}

export class ActNode extends BaseNode<NodeExecutionContextInput, NodeExecutionResult> {
  readonly id: string;
  readonly kind = "act" as const;

  constructor(spec: GraphNodeSpec) {
    super(spec, "file_write");
    this.id = spec.id;
  }

  async execute(_input: NodeExecutionContextInput, rt: SealedNodeRuntime): Promise<NodeExecutionResult> {
    if (!this.spec.tool) {
      throw new Error(`ActNode '${this.id}' requires spec.tool`);
    }
    const res = await rt.proposeTool(this.spec.tool, this.spec.args ?? {});
    return {
      output: res,
      ...(res.earlyOutcome !== undefined ? { outcome: res.earlyOutcome } : {}),
    };
  }
}

export class ReasonNode extends BaseNode<NodeExecutionContextInput, NodeExecutionResult> {
  readonly id: string;
  readonly kind = "reason" as const;

  constructor(spec: GraphNodeSpec) {
    super(spec, "read");
    this.id = spec.id;
  }

  async execute(input: NodeExecutionContextInput, rt: SealedNodeRuntime): Promise<NodeExecutionResult> {
    const turn = await rt.proposeModelTurn({
      nodeId: this.id,
      kind: "reason",
      prompt: this.spec.prompt,
      maxSurface: this.maxSurface,
      nextCursorNodeId: input?.nextCursorNodeId,
      isLoopInline: false,
    });
    return {
      output: turn,
      ...(turn.earlyOutcome !== undefined ? { outcome: turn.earlyOutcome } : {}),
    };
  }
}

export class RepairNode extends BaseNode<NodeExecutionContextInput, NodeExecutionResult> {
  readonly id: string;
  readonly kind = "repair" as const;

  constructor(spec: GraphNodeSpec) {
    super(spec, "file_write");
    this.id = spec.id;
  }

  async execute(input: NodeExecutionContextInput, rt: SealedNodeRuntime): Promise<NodeExecutionResult> {
    const turn = await rt.proposeModelTurn({
      nodeId: this.id,
      kind: "repair",
      prompt: this.spec.prompt,
      maxSurface: this.maxSurface,
      nextCursorNodeId: input?.nextCursorNodeId,
      isLoopInline: false,
    });
    return {
      output: turn,
      ...(turn.earlyOutcome !== undefined ? { outcome: turn.earlyOutcome } : {}),
    };
  }
}

export class VerifyNode extends BaseNode<NodeExecutionContextInput, NodeExecutionResult> {
  readonly id: string;
  readonly kind = "verify" as const;

  constructor(spec: GraphNodeSpec) {
    super(spec, "read");
    this.id = spec.id;
  }

  async execute(_input: NodeExecutionContextInput, rt: SealedNodeRuntime): Promise<NodeExecutionResult> {
    if (!this.spec.verifier) {
      throw new Error(`VerifyNode '${this.id}' missing verifier spec`);
    }
    const vOut = await rt.verify(this.spec.verifier);
    if (vOut.earlyOutcome !== undefined) {
      return { output: vOut, outcome: vOut.earlyOutcome };
    }
    rt.setState("lastVerifierPassed", vOut.passed);
    rt.setState("lastVerifierReason", vOut.reason);
    return {
      edgeSelector: vOut.passed ? "pass" : "fail",
      output: vOut,
    };
  }
}

export class AskNode extends BaseNode<NodeExecutionContextInput, NodeExecutionResult> {
  readonly id: string;
  readonly kind = "ask" as const;

  constructor(spec: GraphNodeSpec) {
    super(spec, "read");
    this.id = spec.id;
  }

  async execute(input: NodeExecutionContextInput, rt: SealedNodeRuntime): Promise<NodeExecutionResult> {
    const res = await rt.ask(this.spec.question ?? "User input required", input?.nextCursorNodeId);
    return {
      output: res,
      ...(res.earlyOutcome !== undefined ? { outcome: res.earlyOutcome } : {}),
    };
  }
}

export class CheckpointNode extends BaseNode<NodeExecutionContextInput, NodeExecutionResult> {
  readonly id: string;
  readonly kind = "checkpoint" as const;

  constructor(spec: GraphNodeSpec) {
    super(spec, "read");
    this.id = spec.id;
  }

  async execute(_input: NodeExecutionContextInput, rt: SealedNodeRuntime): Promise<NodeExecutionResult> {
    const ckpt = await rt.checkpoint(
      this.spec.label ?? `node-${this.id}`,
      this.spec.paths,
      this.reversibility !== "irreversible",
    );
    if (ckpt.earlyOutcome !== undefined) {
      return { output: ckpt, outcome: ckpt.earlyOutcome };
    }
    rt.setState("lastCheckpointId", ckpt.checkpointId);
    return { output: ckpt };
  }
}

export class ConditionNode extends BaseNode<NodeExecutionContextInput, NodeExecutionResult> {
  readonly id: string;
  readonly kind = "condition" as const;

  constructor(spec: GraphNodeSpec) {
    super(spec, "read");
    this.id = spec.id;
  }

  execute(_input: NodeExecutionContextInput, rt: SealedNodeRuntime): NodeExecutionResult {
    if (!this.spec.condition) {
      throw new Error(`ConditionNode '${this.id}' missing condition expression`);
    }
    const condResult = evaluateConditionExpr(this.spec.condition, rt.readState());
    rt.setState(`condition_${this.id}`, condResult);
    return {
      edgeSelector: condResult ? "true" : "false",
      output: condResult,
    };
  }
}

export class LoopNode extends BaseNode<NodeExecutionContextInput, NodeExecutionResult> {
  readonly id: string;
  readonly kind = "loop" as const;

  constructor(spec: GraphNodeSpec) {
    super(spec, "read");
    this.id = spec.id;
  }

  async execute(input: NodeExecutionContextInput, rt: SealedNodeRuntime): Promise<NodeExecutionResult> {
    const maxIter = this.spec.maxIterations ?? input?.maxIterationsCap ?? DEFAULT_GRAPH_CAPS.maxLoopIterations;
    let iter = input?.loopStartIter ?? 0;
    let resumedBodyNodeId = input?.loopResumedBodyNodeId;

    while (iter < maxIter) {
      if (
        resumedBodyNodeId === undefined &&
        this.spec.terminationCondition &&
        evaluateConditionExpr(this.spec.terminationCondition, rt.readState())
      ) {
        break;
      }

      input?.onEnterLoopIteration?.(iter, maxIter);

      if (input?.loopHasBody && input.runLoopBody) {
        const startBodyNode = resumedBodyNodeId;
        resumedBodyNodeId = undefined;
        if (startBodyNode !== null) {
          const bodyRes = await input.runLoopBody(iter, startBodyNode);
          if (bodyRes.outcome !== undefined) {
            return { outcome: bodyRes.outcome };
          }
        }
      } else {
        const turn = await rt.proposeModelTurn({
          nodeId: this.id,
          kind: "loop",
          prompt: this.spec.prompt,
          iteration: iter,
          maxSurface: this.maxSurface,
          isLoopInline: true,
          getLoopFrameCursor: input?.onGetLoopFrameCursor
            ? (completed) => input.onGetLoopFrameCursor!(iter, maxIter, completed)
            : undefined,
        });
        if (turn.earlyOutcome !== undefined) {
          return { outcome: turn.earlyOutcome };
        }
        if (turn.stopReason === "completed") {
          rt.setState("done", true);
          input?.onExitLoopIteration?.();
          break;
        }
        const nextIter = iter + 1;
        const willTerminateNow =
          nextIter >= maxIter ||
          Boolean(this.spec.terminationCondition && evaluateConditionExpr(this.spec.terminationCondition, rt.readState()));
        if (!willTerminateNow && input?.onLoopContinue) {
          const contOutcome = await input.onLoopContinue(nextIter);
          if (contOutcome !== null && contOutcome !== undefined) {
            return { outcome: contOutcome };
          }
        }
      }

      input?.onExitLoopIteration?.();
      iter++;
      if (this.spec.terminationCondition && evaluateConditionExpr(this.spec.terminationCondition, rt.readState())) {
        break;
      }
    }

    const st = rt.readState();
    const terminatedCleanly =
      Boolean(st.done) ||
      (this.spec.terminationCondition ? evaluateConditionExpr(this.spec.terminationCondition, st) : true);

    if (!terminatedCleanly && iter >= maxIter) {
      if (input?.onLoopExhausted) {
        return { outcome: input.onLoopExhausted(maxIter) };
      }
      throw new Error(`LoopNode '${this.id}' exhausted maxIterations (${maxIter}) without meeting terminationCondition`);
    }

    return { output: { iterations: iter, completed: true } };
  }
}

export class StopNode extends BaseNode<NodeExecutionContextInput, NodeExecutionResult> {
  readonly id: string;
  readonly kind = "stop" as const;

  constructor(spec: GraphNodeSpec) {
    super(spec, "read");
    this.id = spec.id;
  }

  async execute(_input: NodeExecutionContextInput, rt: SealedNodeRuntime): Promise<NodeExecutionResult> {
    const res = await rt.stop(this.spec.stopDisposition ?? "succeeded", this.spec.summary);
    return {
      output: res,
      ...(res.earlyOutcome !== undefined ? { outcome: res.earlyOutcome } : {}),
    };
  }
}

export class SpawnNode extends BaseNode<NodeExecutionContextInput, NodeExecutionResult> {
  readonly id: string;
  readonly kind = "spawn" as const;

  constructor(spec: GraphNodeSpec) {
    super(spec, "process_spawn");
    this.id = spec.id;
  }

  async execute(_input: NodeExecutionContextInput, rt: SealedNodeRuntime): Promise<NodeExecutionResult> {
    return rt.spawn(this.spec);
  }
}

export class MergeNode extends BaseNode<NodeExecutionContextInput, NodeExecutionResult> {
  readonly id: string;
  readonly kind = "merge" as const;

  constructor(spec: GraphNodeSpec) {
    super(spec, "file_write");
    this.id = spec.id;
  }

  async execute(_input: NodeExecutionContextInput, rt: SealedNodeRuntime): Promise<NodeExecutionResult> {
    return rt.merge(this.spec);
  }
}

/** Instantiates the concrete BaseNode primitive subclass matching a declarative GraphNodeSpec. */
export function hydrateGraphNode(spec: GraphNodeSpec): BaseNode<NodeExecutionContextInput, NodeExecutionResult> {
  switch (spec.kind) {
    case "retrieve":
      return new RetrieveNode(spec);
    case "act":
      return new ActNode(spec);
    case "reason":
      return new ReasonNode(spec);
    case "repair":
      return new RepairNode(spec);
    case "verify":
      return new VerifyNode(spec);
    case "ask":
      return new AskNode(spec);
    case "checkpoint":
      return new CheckpointNode(spec);
    case "condition":
      return new ConditionNode(spec);
    case "loop":
      return new LoopNode(spec);
    case "stop":
      return new StopNode(spec);
    case "spawn":
      return new SpawnNode(spec);
    case "merge":
      return new MergeNode(spec);
    default:
      throw new Error(`unsupported node kind: ${String((spec as { kind?: unknown }).kind)}`);
  }
}

export type ConditionExpr =
  | {
      op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte";
      path: string;
      value: string | number | boolean | null;
    }
  | {
      op: "exists";
      path: string;
    }
  | {
      op: "not";
      args: [ConditionExpr];
    }
  | {
      op: "and" | "or";
      args: ConditionExpr[];
    };

export const VALID_ID_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
export const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

export function isValidIdentifier(id: string): boolean {
  if (typeof id !== "string" || !VALID_ID_RE.test(id)) return false;
  if (FORBIDDEN_PROTO_KEYS.has(id)) return false;
  for (const part of id.split(".")) {
    if (part.length === 0 || FORBIDDEN_PROTO_KEYS.has(part)) return false;
  }
  return true;
}

export function validateConditionExpr(expr: ConditionExpr, depth = 1, maxDepth = 8): string | null {
  if (depth > maxDepth) {
    return `ConditionNode AST depth ${depth} exceeds max depth ${maxDepth}`;
  }
  if (!expr || typeof expr !== "object") {
    return "ConditionNode expression must be an object";
  }
  switch (expr.op) {
    case "eq":
    case "neq":
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      if (!isValidIdentifier(expr.path)) {
        return `ConditionNode invalid or prototype-polluting path: ${String(expr.path)}`;
      }
      const v = expr.value;
      if (v !== null && typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
        return "ConditionNode comparison value must be a primitive";
      }
      return null;
    }
    case "exists": {
      if (!isValidIdentifier(expr.path)) {
        return `ConditionNode invalid or prototype-polluting path: ${String(expr.path)}`;
      }
      return null;
    }
    case "not": {
      if (!Array.isArray(expr.args) || expr.args.length !== 1) {
        return "ConditionNode 'not' requires exactly 1 child expression";
      }
      return validateConditionExpr(expr.args[0], depth + 1, maxDepth);
    }
    case "and":
    case "or": {
      if (!Array.isArray(expr.args) || expr.args.length === 0 || expr.args.length > 16) {
        return `ConditionNode '${expr.op}' requires 1..16 child expressions`;
      }
      for (const child of expr.args) {
        const err = validateConditionExpr(child, depth + 1, maxDepth);
        if (err) return err;
      }
      return null;
    }
    default:
      return `ConditionNode unsupported operator: ${String((expr as { op?: unknown }).op)}`;
  }
}

export function resolveDottedStatePath(state: ReadonlyMap<string, unknown> | Record<string, unknown>, dottedPath: string): { exists: boolean; value: unknown } {
  if (!isValidIdentifier(dottedPath)) {
    throw new Error(`illegal state path: ${dottedPath}`);
  }
  const parts = dottedPath.split(".");
  let cur: unknown = state;
  for (const part of parts) {
    if (FORBIDDEN_PROTO_KEYS.has(part)) {
      throw new Error(`forbidden prototype key in state path: ${part}`);
    }
    if (cur instanceof Map) {
      if (!cur.has(part)) return { exists: false, value: undefined };
      cur = cur.get(part);
    } else if (cur !== null && typeof cur === "object" && Object.prototype.hasOwnProperty.call(cur, part)) {
      cur = (cur as Record<string, unknown>)[part];
    } else {
      return { exists: false, value: undefined };
    }
  }
  return { exists: cur !== undefined, value: cur };
}

export function evaluateConditionExpr(
  expr: ConditionExpr,
  state: ReadonlyMap<string, unknown> | Record<string, unknown>,
  depth = 1,
): boolean {
  if (depth > 8) throw new Error("ConditionNode max AST depth (8) exceeded");
  switch (expr.op) {
    case "exists":
      return resolveDottedStatePath(state, expr.path).exists;
    case "eq":
      return resolveDottedStatePath(state, expr.path).value === expr.value;
    case "neq":
      return resolveDottedStatePath(state, expr.path).value !== expr.value;
    case "gt": {
      const v = resolveDottedStatePath(state, expr.path).value;
      return typeof v === "number" && typeof expr.value === "number" && v > expr.value;
    }
    case "gte": {
      const v = resolveDottedStatePath(state, expr.path).value;
      return typeof v === "number" && typeof expr.value === "number" && v >= expr.value;
    }
    case "lt": {
      const v = resolveDottedStatePath(state, expr.path).value;
      return typeof v === "number" && typeof expr.value === "number" && v < expr.value;
    }
    case "lte": {
      const v = resolveDottedStatePath(state, expr.path).value;
      return typeof v === "number" && typeof expr.value === "number" && v <= expr.value;
    }
    case "not":
      return !evaluateConditionExpr(expr.args[0], state, depth + 1);
    case "and":
      return expr.args.every((c) => evaluateConditionExpr(c, state, depth + 1));
    case "or":
      return expr.args.some((c) => evaluateConditionExpr(c, state, depth + 1));
  }
}

export interface ModelToolProposal {
  tool: string;
  args: unknown;
}

export interface ModelTurnInput {
  runId: string;
  nodeId: string;
  iteration: number;
  prompt?: string;
  state: Record<string, unknown>;
  observations: readonly unknown[];
  allowedTools: readonly string[];
  nowMs: number;
  random: () => number;
}

export interface ModelTurnResponse {
  proposals?: ModelToolProposal[];
  finalAnswer?: string;
  stopReason?: "completed" | "abstain" | "continue";
  rawError?: string;
  tokensIn?: number;
  tokensOut?: number;
  estimatedCostUsd?: number;
  usageEstimated?: boolean;
  emitSubgraph?: GraphManifestSpec;
}

export type ModelTurnHandler = (input: ModelTurnInput) => Promise<ModelTurnResponse> | ModelTurnResponse;

export type BuiltinVerifierKind = "file_hash" | "json_valid" | "schema_check" | "noop_read_only" | "host_hook";

export interface VerifierCheckSpec {
  verifierKind: BuiltinVerifierKind;
  targetNodeId?: string;
  effectEventId?: number;
  coversEffectEventIds?: readonly number[];
  path?: string;
  expectedSha256?: string;
  requiredKeys?: readonly string[];
  hookName?: string;
}

export interface GraphEdgeSpec {
  from: string;
  to: string;
  when?: "always" | "true" | "false" | "pass" | "fail";
  isRepairEdge?: boolean;
  maxRepairRounds?: number;
  sourceSpan?: SourceSpan;
}

export interface GraphNodeSpec {
  id: string;
  kind: NodeKind;
  declaredEffectClass?: EffectClass;
  reversibility?: Reversibility;
  compensate?: CompensateActionSpec;
  maxSurface?: StaticMaxSurface;
  sourceSpan?: SourceSpan;
  tool?: string;
  args?: Record<string, unknown>;
  prompt?: string;
  maxRepairRounds?: number;
  verifier?: VerifierCheckSpec;
  question?: string;
  label?: string;
  paths?: readonly string[];
  bodyNodes?: readonly GraphNodeSpec[];
  bodyEdges?: readonly GraphEdgeSpec[];
  bodyEntryNodeId?: string;
  maxIterations?: number;
  terminationCondition?: ConditionExpr;
  condition?: ConditionExpr;
  stopDisposition?: "succeeded" | "abstain" | "failed";
  summary?: string;
}

export interface GraphCaps {
  maxNodes: number;
  maxEdges: number;
  maxDepth: number;
  maxFanout: number;
  maxLoopIterations: number;
  maxRepairRounds: number;
  maxTotalRetry: number;
  maxRetryProduct: number;
  maxToolsPerTurn: number;
}

export const DEFAULT_GRAPH_CAPS: Readonly<GraphCaps> = Object.freeze({
  maxNodes: 64,
  maxEdges: 128,
  maxDepth: 12,
  maxFanout: 16,
  maxLoopIterations: 40,
  maxRepairRounds: 5,
  maxTotalRetry: 64,
  maxRetryProduct: 64,
  maxToolsPerTurn: 16,
});

export interface GraphManifestSpec {
  id: string;
  version: string;
  tier?: "direct" | "plan" | "auto";
  profile?: "coding" | "file-research" | "desktop" | "tester";
  entryNodeId: string;
  nodes: readonly GraphNodeSpec[];
  edges: readonly GraphEdgeSpec[];
  planEnvelope?: PlanEnvelope;
  constraints?: readonly ConstraintSpec[];
  caps?: Partial<GraphCaps>;
  sourceSpan?: SourceSpan;
}

export interface BuildDirectGraphOptions {
  id: string;
  version?: string;
  profile?: "coding" | "file-research" | "desktop" | "tester";
  tool?: string;
  args?: Record<string, unknown>;
  prompt?: string;
  readOnly?: boolean;
  verify?: VerifierCheckSpec;
  declaredEffectClass?: EffectClass;
  planEnvelope?: PlanEnvelope;
  constraints?: readonly ConstraintSpec[];
  caps?: Partial<GraphCaps>;
}

/** First-party Direct graph builder covering 1-shot Q&A, single read retrieval, and single verified write actions. */
export function buildDirectGraph(opts: BuildDirectGraphOptions): GraphManifestSpec {
  const version = opts.version ?? "1.0.0";
  if (opts.tool) {
    if (opts.readOnly || opts.tool === "read_file") {
      return {
        id: opts.id,
        version,
        tier: "direct",
        profile: opts.profile ?? "coding",
        entryNodeId: "retrieve-1",
        nodes: [
          {
            id: "retrieve-1",
            kind: "retrieve",
            declaredEffectClass: "read",
            tool: opts.tool,
            args: opts.args ?? {},
          },
          { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
        ],
        edges: [{ from: "retrieve-1", to: "stop-1" }],
        planEnvelope: opts.planEnvelope ?? {
          allowedTools: [opts.tool],
          maxEffectClass: "read",
          allowOutsideRoot: false,
        },
        constraints: opts.constraints,
        caps: opts.caps,
      };
    }

    const verifySpec: VerifierCheckSpec =
      opts.verify ??
      (opts.tool === "write_file"
        ? { verifierKind: "file_hash", targetNodeId: "act-1" }
        : { verifierKind: "noop_read_only" });

    return {
      id: opts.id,
      version,
      tier: "direct",
      profile: opts.profile ?? "coding",
      entryNodeId: "act-1",
      nodes: [
        {
          id: "act-1",
          kind: "act",
          ...(opts.declaredEffectClass ? { declaredEffectClass: opts.declaredEffectClass } : {}),
          tool: opts.tool,
          args: opts.args ?? {},
        },
        { id: "verify-1", kind: "verify", verifier: verifySpec },
        { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
      ],
      edges: [
        { from: "act-1", to: "verify-1" },
        { from: "verify-1", to: "stop-1", when: "pass" },
      ],
      ...(opts.planEnvelope ? { planEnvelope: opts.planEnvelope } : {}),
      constraints: opts.constraints,
      caps: opts.caps,
    };
  }

  return {
    id: opts.id,
    version,
    tier: "direct",
    profile: opts.profile ?? "coding",
    entryNodeId: "reason-1",
    nodes: [
      {
        id: "reason-1",
        kind: "reason",
        declaredEffectClass: opts.declaredEffectClass ?? "read",
        prompt: opts.prompt,
      },
      { id: "stop-1", kind: "stop", stopDisposition: "succeeded" },
    ],
    edges: [{ from: "reason-1", to: "stop-1" }],
    ...(opts.planEnvelope ? { planEnvelope: opts.planEnvelope } : {}),
    constraints: opts.constraints,
    caps: opts.caps,
  };
}

export interface BuildReActGraphOptions {
  id: string;
  version?: string;
  tier?: "direct" | "plan" | "auto";
  profile?: "coding" | "file-research" | "desktop" | "tester";
  prompt?: string;
  maxIterations?: number;
  declaredEffectClass?: EffectClass;
  verify?: VerifierCheckSpec;
  planEnvelope?: PlanEnvelope;
  constraints?: readonly ConstraintSpec[];
  caps?: Partial<GraphCaps>;
  maxSurface?: StaticMaxSurface;
}

/** First-party ReAct LoopNode graph builder supporting bounded interactive or automated multi-turn reasoning. */
export function buildReActGraph(opts: BuildReActGraphOptions): GraphManifestSpec {
  const version = opts.version ?? "1.0.0";
  const nodes: GraphNodeSpec[] = [
    {
      id: "loop-1",
      kind: "loop",
      declaredEffectClass: opts.declaredEffectClass ?? "file_write",
      prompt: opts.prompt,
      maxIterations: opts.maxIterations ?? 10,
      terminationCondition: { op: "eq", path: "done", value: true },
      ...(opts.maxSurface ? { maxSurface: opts.maxSurface } : {}),
    },
  ];
  const edges: GraphEdgeSpec[] = [];

  if (opts.verify) {
    nodes.push({ id: "verify-1", kind: "verify", verifier: opts.verify });
    edges.push({ from: "loop-1", to: "verify-1" });
    edges.push({ from: "verify-1", to: "stop-1", when: "pass" });
  } else {
    edges.push({ from: "loop-1", to: "stop-1" });
  }
  nodes.push({ id: "stop-1", kind: "stop", stopDisposition: "succeeded" });

  return {
    id: opts.id,
    version,
    tier: opts.tier ?? "plan",
    profile: opts.profile ?? "coding",
    entryNodeId: "loop-1",
    nodes,
    edges,
    ...(opts.planEnvelope ? { planEnvelope: opts.planEnvelope } : {}),
    constraints: opts.constraints,
    caps: opts.caps,
  };
}

export interface PlanVerifyRepairStep {
  id?: string;
  tool: string;
  args: Record<string, unknown>;
  declaredEffectClass?: EffectClass;
  reversibility?: Reversibility;
  compensate?: CompensateActionSpec;
}

export interface BuildPlanVerifyRepairGraphOptions {
  id: string;
  version?: string;
  tier?: "direct" | "plan" | "auto";
  profile?: "coding" | "file-research" | "desktop" | "tester";
  checkpointLabel?: string;
  steps: readonly PlanVerifyRepairStep[];
  verify: VerifierCheckSpec;
  repairPrompt?: string;
  repairEffectClass?: EffectClass;
  maxRepairRounds?: number;
  planEnvelope?: PlanEnvelope;
  constraints?: readonly ConstraintSpec[];
  caps?: Partial<GraphCaps>;
}

/** First-party Plan-Verify-Repair DAG builder with upfront checkpoint and bounded repair cycle. */
export function buildPlanVerifyRepairGraph(opts: BuildPlanVerifyRepairGraphOptions): GraphManifestSpec {
  if (!opts.steps || opts.steps.length === 0) {
    throw new Error("buildPlanVerifyRepairGraph requires at least one action step");
  }
  const version = opts.version ?? "1.0.0";
  const nodes: GraphNodeSpec[] = [{ id: "ckpt-1", kind: "checkpoint", label: opts.checkpointLabel ?? opts.id }];
  const edges: GraphEdgeSpec[] = [];

  let prevId = "ckpt-1";
  for (let i = 0; i < opts.steps.length; i++) {
    const s = opts.steps[i];
    const stepId = s.id ?? `act-${i + 1}`;
    nodes.push({
      id: stepId,
      kind: "act",
      tool: s.tool,
      args: s.args,
      ...(s.declaredEffectClass ? { declaredEffectClass: s.declaredEffectClass } : {}),
      ...(s.reversibility ? { reversibility: s.reversibility } : {}),
      ...(s.compensate ? { compensate: s.compensate } : {}),
    });
    edges.push({ from: prevId, to: stepId });
    prevId = stepId;
  }

  nodes.push({ id: "verify-1", kind: "verify", verifier: opts.verify });
  edges.push({ from: prevId, to: "verify-1" });

  nodes.push({
    id: "repair-1",
    kind: "repair",
    declaredEffectClass: opts.repairEffectClass ?? "file_write",
    prompt: opts.repairPrompt ?? "Repair verification failure.",
  });
  nodes.push({ id: "stop-1", kind: "stop", stopDisposition: "succeeded" });

  edges.push({ from: "verify-1", to: "stop-1", when: "pass" });
  edges.push({
    from: "verify-1",
    to: "repair-1",
    when: "fail",
    isRepairEdge: true,
    maxRepairRounds: opts.maxRepairRounds ?? 2,
  });
  edges.push({ from: "repair-1", to: "verify-1" });

  return {
    id: opts.id,
    version,
    tier: opts.tier ?? "plan",
    profile: opts.profile ?? "coding",
    entryNodeId: "ckpt-1",
    nodes,
    edges,
    ...(opts.planEnvelope ? { planEnvelope: opts.planEnvelope } : {}),
    constraints: opts.constraints,
    caps: opts.caps,
  };
}
