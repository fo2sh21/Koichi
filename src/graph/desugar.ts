import { sha256Hex } from "../core/state-dir.ts";
import {
  ALWAYS_ASK_EFFECT_CLASSES,
  EFFECT_CLASS_RANK,
  effectClassOf,
  isSelfConfigPath,
  isValidDeclaredEffectClass,
  resolveInAllowedRoots,
  type EffectClass,
  type Reversibility,
} from "../tools/contracts.ts";
import { defaultRegistry, toolFingerprint, type ToolRegistry } from "../tools/registry.ts";
import { check, type ConstraintSpec, type OutsideRootPolicy, type PlanEnvelope } from "../gateway/gateway.ts";
import type { HostVerifierFn } from "./verifier.ts";
import {
  DEFAULT_GRAPH_CAPS,
  hydrateGraphNode,
  isValidIdentifier,
  validateConditionExpr,
  type BaseNode,
  type CompensateActionSpec,
  type GraphCaps,
  type GraphEdgeSpec,
  type GraphManifestSpec,
  type GraphNodeSpec,
  type NodeExecutionContextInput,
  type NodeExecutionResult,
  type NodeKind,
  type SourceSpan,
  type StaticMaxSurface,
} from "./nodes.ts";

export interface RegistrySnapshotEntry {
  id: string;
  kind: "tool" | "verifier";
  version: string;
  effectiveEffectClass: EffectClass;
}

export interface RegistrySnapshot {
  entries: readonly RegistrySnapshotEntry[];
  /** Hash of `entries` only (byte-identical to pre-M0 snapshots). */
  snapshotHash: string;
  /** `ToolRegistry.version` at pin time (informational). Absent on snapshots written before M0.2. */
  registryVersion?: string;
  /** `toolFingerprint` per tool at pin time. Absent on snapshots written before M0.2b. */
  toolFingerprints?: Readonly<Record<string, string>>;
}

/**
 * `allowedTools` plus every `tool` / `allowedTools` string in `roots`. Callers pass structural
 * roots only (manifests, the pending proposal), never observations or state values.
 */
export function collectUsedTools(allowedTools: readonly string[], ...roots: unknown[]): Set<string> {
  const used = new Set(allowedTools);
  const seen = new Set<unknown>();
  const walk = (v: unknown): void => {
    if (v === null || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) {
      for (const x of v) walk(x);
      return;
    }
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (k === "tool" && typeof x === "string") used.add(x);
      else if (k === "allowedTools" && Array.isArray(x)) for (const t of x) typeof t === "string" && used.add(t);
      else walk(x);
    }
  };
  for (const r of roots) walk(r);
  return used;
}

export function captureRegistrySnapshot(
  verifierHooks?: ReadonlyMap<string, HostVerifierFn>,
  registry: ToolRegistry = defaultRegistry(),
): RegistrySnapshot {
  const entries: RegistrySnapshotEntry[] = [];
  for (const name of Array.from(registry.tools.keys()).sort()) {
    const def = registry.tools.get(name)!;
    entries.push({
      id: name,
      kind: "tool",
      version: def.version ?? "1.0.0",
      effectiveEffectClass: effectClassOf(def),
    });
  }
  const builtInVerifiers = ["file_hash", "json_valid", "schema_check", "noop_read_only", "host_hook"];
  for (const v of builtInVerifiers.sort()) {
    entries.push({
      id: v,
      kind: "verifier",
      version: "1.0.0",
      effectiveEffectClass: "read",
    });
  }
  if (verifierHooks) {
    for (const hookName of Array.from(verifierHooks.keys()).sort()) {
      const hookFn = verifierHooks.get(hookName);
      entries.push({
        id: `hook:${hookName}`,
        kind: "verifier",
        version: hookFn ? sha256Hex(hookFn.toString()).slice(0, 16) : "1.0.0",
        effectiveEffectClass: "read",
      });
    }
  }
  const snapshotHash = sha256Hex(JSON.stringify(entries));
  const toolFingerprints: Record<string, string> = {};
  for (const [name, def] of registry.tools) toolFingerprints[name] = toolFingerprint(def);
  return {
    entries: Object.freeze(entries),
    snapshotHash,
    registryVersion: registry.version,
    toolFingerprints: Object.freeze(toolFingerprints),
  };
}

export type RegistryParity =
  | { ok: true }
  /** `changed` set: only used tools changed; the run may continue after re-approval and a re-pin. */
  | { ok: false; reason: string; changed?: readonly string[] };

/**
 * Verifier and host-hook entries must match exactly. Tools are compared only when the run uses
 * them (`usedTools`; omitted = every pinned tool) and the pin holds them:
 * - a tool added, an unused tool changed/removed, or a used name the pin never held: ok;
 * - a used tool removed: invalid (no `changed`);
 * - a used tool changed: `changed` lists it.
 * Snapshots from M0.2b on compare `toolFingerprints`; older ones compare the per-tool entry
 * (`version`, `effectiveEffectClass`).
 */
export function verifyRegistrySnapshotParity(
  pinned: RegistrySnapshot,
  verifierHooks?: ReadonlyMap<string, HostVerifierFn>,
  registry: ToolRegistry = defaultRegistry(),
  usedTools?: Iterable<string>,
): RegistryParity {
  const live = captureRegistrySnapshot(verifierHooks, registry);
  const verifierKey = (s: RegistrySnapshot): string => JSON.stringify(s.entries.filter((e) => e.kind === "verifier"));
  if (verifierKey(live) !== verifierKey(pinned)) {
    return {
      ok: false,
      reason: `registry_invalidated: verifier set changed (pinned snapshot ${pinned.snapshotHash.slice(0, 12)} != live ${live.snapshotHash.slice(0, 12)})`,
    };
  }
  const pinnedTool = new Map(pinned.entries.filter((e) => e.kind === "tool").map((e) => [e.id, e]));
  const liveTool = new Map(live.entries.filter((e) => e.kind === "tool").map((e) => [e.id, e]));
  // A tool added since the pin cannot be in use, so the default is the pinned set.
  const names = usedTools ? new Set(usedTools) : new Set(pinnedTool.keys());
  const removed: string[] = [];
  const changed: string[] = [];
  for (const name of [...names].sort()) {
    // A name the pin never held (a tool added later, or one the gateway refused) has nothing to
    // compare against; the gateway and desugar already handle tools that do not exist.
    const fps = pinned.toolFingerprints;
    if (fps ? !Object.hasOwn(fps, name) : !pinnedTool.has(name)) continue;
    const def = registry.tools.get(name);
    if (!def) {
      removed.push(name);
      continue;
    }
    if (pinned.toolFingerprints) {
      if (pinned.toolFingerprints[name] !== toolFingerprint(def)) changed.push(name);
      continue;
    }
    const was = pinnedTool.get(name)!;
    const now = liveTool.get(name)!;
    if (was.version !== now.version || was.effectiveEffectClass !== now.effectiveEffectClass) changed.push(name);
  }
  if (removed.length > 0) {
    return { ok: false, reason: `registry_invalidated: used tool(s) removed: ${removed.join(", ")}` };
  }
  if (changed.length > 0) {
    return { ok: false, reason: `registry_changed: used tool(s) changed: ${changed.join(", ")}`, changed };
  }
  return { ok: true };
}

export interface DesugaredNode {
  id: string;
  pathId: string;
  kind: NodeKind;
  declaredEffectClass: EffectClass;
  effectiveEffectClass: EffectClass;
  reversibility: Reversibility;
  compensate?: CompensateActionSpec;
  maxSurface?: StaticMaxSurface;
  sourceSpan?: SourceSpan;
  inProjectRoot: boolean;
  spec: GraphNodeSpec;
  instance: BaseNode<NodeExecutionContextInput, NodeExecutionResult>;
  desugaredBody?: DesugaredGraph;
}

export interface DesugaredGraph {
  id: string;
  version: string;
  tier: "direct" | "plan" | "auto";
  profile: "coding" | "file-research" | "desktop" | "tester";
  entryNodeId: string;
  nodes: ReadonlyMap<string, DesugaredNode>;
  pathIdMap: ReadonlyMap<string, string>;
  edgesByFrom: ReadonlyMap<string, readonly GraphEdgeSpec[]>;
  allEdges: readonly GraphEdgeSpec[];
  planEnvelope: PlanEnvelope;
  constraints: readonly ConstraintSpec[];
  caps: GraphCaps;
  registrySnapshot: RegistrySnapshot;
  maxEffectClass: EffectClass;
  hasIrreversible: boolean;
  hasOutsideRootWrite: boolean;
  maxRetryProduct: number;
  totalRetryBudget: number;
  maxPathDepth: number;
}

function formatSpan(span?: SourceSpan): string {
  if (!span) return "unknown-span";
  const parts: string[] = [];
  if (span.file) parts.push(span.file);
  if (span.path) parts.push(span.path);
  if (span.line !== undefined) parts.push(`L${span.line}`);
  if (span.column !== undefined) parts.push(`C${span.column}`);
  return parts.length > 0 ? parts.join(":") : "unknown-span";
}

function assertPositiveSafeInt(val: unknown, name: string, span?: SourceSpan): number {
  if (typeof val !== "number" || !Number.isSafeInteger(val) || !(val >= 1)) {
    throw new Error(`desugar invalid ${name}=${String(val)} at [${formatSpan(span)}]: must be a positive safe integer`);
  }
  return val;
}

export interface DesugarOptions {
  projectRoot: string;
  outsideRootPolicy?: OutsideRootPolicy;
  harnessRoot?: string;
  verifierHooks?: ReadonlyMap<string, HostVerifierFn>;
  nestingDepth?: number;
  parentRetryMultiplier?: number;
  pathPrefix?: string;
  /** The run's tool registry (default: `defaultRegistry()`). */
  registry?: ToolRegistry;
}

export function desugarManifest(manifest: GraphManifestSpec, opts: DesugarOptions): DesugaredGraph {
  const registry = opts.registry ?? defaultRegistry();
  const registrySnapshot = captureRegistrySnapshot(opts.verifierHooks, registry);
  const rawCaps = manifest.caps ?? {};
  const caps: GraphCaps = {
    maxNodes:
      rawCaps.maxNodes !== undefined
        ? assertPositiveSafeInt(rawCaps.maxNodes, "caps.maxNodes", manifest.sourceSpan)
        : DEFAULT_GRAPH_CAPS.maxNodes,
    maxEdges:
      rawCaps.maxEdges !== undefined
        ? assertPositiveSafeInt(rawCaps.maxEdges, "caps.maxEdges", manifest.sourceSpan)
        : DEFAULT_GRAPH_CAPS.maxEdges,
    maxDepth:
      rawCaps.maxDepth !== undefined
        ? assertPositiveSafeInt(rawCaps.maxDepth, "caps.maxDepth", manifest.sourceSpan)
        : DEFAULT_GRAPH_CAPS.maxDepth,
    maxFanout:
      rawCaps.maxFanout !== undefined
        ? assertPositiveSafeInt(rawCaps.maxFanout, "caps.maxFanout", manifest.sourceSpan)
        : DEFAULT_GRAPH_CAPS.maxFanout,
    maxLoopIterations:
      rawCaps.maxLoopIterations !== undefined
        ? assertPositiveSafeInt(rawCaps.maxLoopIterations, "caps.maxLoopIterations", manifest.sourceSpan)
        : DEFAULT_GRAPH_CAPS.maxLoopIterations,
    maxRepairRounds:
      rawCaps.maxRepairRounds !== undefined
        ? assertPositiveSafeInt(rawCaps.maxRepairRounds, "caps.maxRepairRounds", manifest.sourceSpan)
        : DEFAULT_GRAPH_CAPS.maxRepairRounds,
    maxTotalRetry:
      rawCaps.maxTotalRetry !== undefined
        ? assertPositiveSafeInt(rawCaps.maxTotalRetry, "caps.maxTotalRetry", manifest.sourceSpan)
        : DEFAULT_GRAPH_CAPS.maxTotalRetry,
    maxRetryProduct:
      rawCaps.maxRetryProduct !== undefined
        ? assertPositiveSafeInt(rawCaps.maxRetryProduct, "caps.maxRetryProduct", manifest.sourceSpan)
        : DEFAULT_GRAPH_CAPS.maxRetryProduct,
    maxToolsPerTurn:
      rawCaps.maxToolsPerTurn !== undefined
        ? assertPositiveSafeInt(rawCaps.maxToolsPerTurn, "caps.maxToolsPerTurn", manifest.sourceSpan)
        : DEFAULT_GRAPH_CAPS.maxToolsPerTurn,
  };

  if (!(caps.maxNodes <= DEFAULT_GRAPH_CAPS.maxNodes)) {
    throw new Error(`desugar cap overflow: caps.maxNodes=${caps.maxNodes} > ${DEFAULT_GRAPH_CAPS.maxNodes} at [${formatSpan(manifest.sourceSpan)}]`);
  }
  if (!(caps.maxEdges <= DEFAULT_GRAPH_CAPS.maxEdges)) {
    throw new Error(`desugar cap overflow: caps.maxEdges=${caps.maxEdges} > ${DEFAULT_GRAPH_CAPS.maxEdges} at [${formatSpan(manifest.sourceSpan)}]`);
  }
  if (!(caps.maxDepth <= DEFAULT_GRAPH_CAPS.maxDepth)) {
    throw new Error(`desugar cap overflow: caps.maxDepth=${caps.maxDepth} > ${DEFAULT_GRAPH_CAPS.maxDepth} at [${formatSpan(manifest.sourceSpan)}]`);
  }
  if (!(caps.maxFanout <= DEFAULT_GRAPH_CAPS.maxFanout)) {
    throw new Error(`desugar cap overflow: caps.maxFanout=${caps.maxFanout} > ${DEFAULT_GRAPH_CAPS.maxFanout} at [${formatSpan(manifest.sourceSpan)}]`);
  }
  if (!(caps.maxLoopIterations <= DEFAULT_GRAPH_CAPS.maxLoopIterations)) {
    throw new Error(
      `desugar cap overflow: caps.maxLoopIterations=${caps.maxLoopIterations} > ${DEFAULT_GRAPH_CAPS.maxLoopIterations} at [${formatSpan(manifest.sourceSpan)}]`,
    );
  }
  if (!(caps.maxRepairRounds <= DEFAULT_GRAPH_CAPS.maxRepairRounds)) {
    throw new Error(
      `desugar cap overflow: caps.maxRepairRounds=${caps.maxRepairRounds} > ${DEFAULT_GRAPH_CAPS.maxRepairRounds} at [${formatSpan(manifest.sourceSpan)}]`,
    );
  }
  if (!(caps.maxTotalRetry <= DEFAULT_GRAPH_CAPS.maxTotalRetry)) {
    throw new Error(
      `desugar cap overflow: caps.maxTotalRetry=${caps.maxTotalRetry} > ${DEFAULT_GRAPH_CAPS.maxTotalRetry} at [${formatSpan(manifest.sourceSpan)}]`,
    );
  }
  if (!(caps.maxRetryProduct <= DEFAULT_GRAPH_CAPS.maxRetryProduct)) {
    throw new Error(
      `desugar cap overflow: caps.maxRetryProduct=${caps.maxRetryProduct} > ${DEFAULT_GRAPH_CAPS.maxRetryProduct} at [${formatSpan(manifest.sourceSpan)}]`,
    );
  }
  if (!(caps.maxToolsPerTurn <= DEFAULT_GRAPH_CAPS.maxToolsPerTurn)) {
    throw new Error(
      `desugar cap overflow: caps.maxToolsPerTurn=${caps.maxToolsPerTurn} > ${DEFAULT_GRAPH_CAPS.maxToolsPerTurn} at [${formatSpan(manifest.sourceSpan)}]`,
    );
  }

  const currentDepth = opts.nestingDepth ?? 1;
  if (!(currentDepth <= caps.maxDepth)) {
    throw new Error(`desugar maxDepth (${caps.maxDepth}) exceeded at depth ${currentDepth} [${formatSpan(manifest.sourceSpan)}]`);
  }

  if (!Array.isArray(manifest.nodes) || manifest.nodes.length === 0) {
    throw new Error(`desugar: manifest must contain at least 1 node [${formatSpan(manifest.sourceSpan)}]`);
  }
  if (!(manifest.nodes.length <= caps.maxNodes)) {
    const offender = manifest.nodes[caps.maxNodes] ?? manifest.nodes[manifest.nodes.length - 1];
    throw new Error(
      `desugar maxNodes (${caps.maxNodes}) exceeded (${manifest.nodes.length} nodes) at [${formatSpan(offender?.sourceSpan ?? manifest.sourceSpan)}]`,
    );
  }
  if (!Array.isArray(manifest.edges) || !(manifest.edges.length <= caps.maxEdges)) {
    const offender = Array.isArray(manifest.edges) ? manifest.edges[caps.maxEdges] : undefined;
    throw new Error(
      `desugar maxEdges (${caps.maxEdges}) exceeded at [${formatSpan(offender?.sourceSpan ?? manifest.sourceSpan)}]`,
    );
  }

  const nodesMap = new Map<string, DesugaredNode>();
  const pathIdMap = new Map<string, string>();
  const allowedRoots = opts.outsideRootPolicy?.allowedRoots ?? [];
  let maxEffectClass: EffectClass = "read";
  let hasIrreversible = false;
  let hasOutsideRootWrite = false;
  let hasModelNode = false;
  const referencedTools = new Set<string>();
  const parentMultiplier = opts.parentRetryMultiplier ?? 1;
  let maxRetryProduct = parentMultiplier;
  let totalRetryBudget = 0;

  for (const n of manifest.nodes) {
    if (!isValidIdentifier(n.id)) {
      throw new Error(`desugar invalid node id '${String(n.id)}' at [${formatSpan(n.sourceSpan)}]`);
    }
    if (nodesMap.has(n.id)) {
      throw new Error(`desugar duplicate node id '${n.id}' at [${formatSpan(n.sourceSpan)}]`);
    }

    if (n.kind === "spawn" || n.kind === "merge") {
      throw new Error(
        `desugar: ${n.kind} node '${n.id}' is not supported in Phase 2 (arrives in Phase 3) at [${formatSpan(n.sourceSpan)}]`,
      );
    }

    const pathId = opts.pathPrefix ? `${opts.pathPrefix}.${n.id}` : n.id;
    const nodeSpan: SourceSpan =
      n.sourceSpan && (n.sourceSpan.path || n.sourceSpan.file || n.sourceSpan.line !== undefined)
        ? n.sourceSpan
        : { ...(n.sourceSpan ?? {}), path: pathId };

    let registryEffective: EffectClass = "read";
    let defaultReversibility: Reversibility = "reversible";
    let inProjectRoot = true;

    if (n.kind === "retrieve" || n.kind === "act") {
      const def = n.tool ? registry.tools.get(n.tool) : undefined;
      if (!n.tool || !def) {
        throw new Error(`desugar unknown tool '${String(n.tool)}' on node '${n.id}' at [${formatSpan(nodeSpan)}]`);
      }
      referencedTools.add(n.tool);
      if (n.kind === "retrieve" && def.tier !== "read") {
        throw new Error(`desugar RetrieveNode '${n.id}' cannot use non-read tool '${n.tool}' at [${formatSpan(nodeSpan)}]`);
      }
      registryEffective = effectClassOf(def);
      defaultReversibility = def.reversibility ?? "reversible";

      const pathArg = n.args?.path;
      if (typeof pathArg === "string" && pathArg.length > 0) {
        const resolved = resolveInAllowedRoots(opts.projectRoot, allowedRoots, pathArg);
        if (resolved.status === "ok" || resolved.status === "missing") {
          inProjectRoot = resolved.inProjectRoot;
          const targetAbs = resolved.status === "ok" ? resolved.abs : resolved.candidateAbs;
          if (isSelfConfigPath(targetAbs, opts.harnessRoot)) {
            registryEffective = "self_config";
          }
          if (!inProjectRoot && def.tier !== "read") {
            hasOutsideRootWrite = true;
          }
        }
      }
    } else if (n.kind === "reason" || n.kind === "repair") {
      hasModelNode = true;
      registryEffective = n.declaredEffectClass ?? manifest.planEnvelope?.maxEffectClass ?? "read";
    } else if (n.kind === "loop") {
      registryEffective = n.declaredEffectClass ?? "read";
    }

    const declared: EffectClass = n.declaredEffectClass ?? registryEffective;
    if (!isValidDeclaredEffectClass(declared, registryEffective)) {
      throw new Error(
        `desugar privilege downgrade or sibling swap on node '${n.id}': declared='${declared}' vs registryEffective='${registryEffective}' at [${formatSpan(nodeSpan)}]`,
      );
    }

    const reversibility: Reversibility = n.reversibility ?? defaultReversibility;
    if (defaultReversibility === "irreversible" && reversibility !== "irreversible") {
      throw new Error(`desugar node '${n.id}' cannot downgrade irreversible tool to '${reversibility}' at [${formatSpan(nodeSpan)}]`);
    }
    if (reversibility === "compensable" && !n.compensate) {
      throw new Error(`desugar compensable node '${n.id}' must declare a compensate spec at [${formatSpan(nodeSpan)}]`);
    }
    if (n.compensate?.tool) {
      const compDef = registry.tools.get(n.compensate.tool);
      if (!compDef) {
        throw new Error(
          `desugar node '${n.id}' compensate declares unknown tool '${n.compensate.tool}' at [${formatSpan(nodeSpan)}]`,
        );
      }
      referencedTools.add(n.compensate.tool);
      const compVerdict = check(n.compensate.tool, n.compensate.args ?? {}, {
        registry,
        mode: "build",
        projectRoot: opts.projectRoot,
        outsideRootPolicy: opts.outsideRootPolicy,
        constraints: manifest.constraints,
        planEnvelope: manifest.planEnvelope,
        harnessRoot: opts.harnessRoot,
      });
      if (compVerdict.verdict === "deny") {
        throw new Error(
          `desugar node '${n.id}' compensate tool '${n.compensate.tool}' denied: ${compVerdict.reason} at [${formatSpan(nodeSpan)}]`,
        );
      }
      const compEff =
        compVerdict.effectiveEffectClass ?? effectClassOf(compDef);
      if (compEff === "self_config") {
        maxEffectClass = "self_config";
      } else if (compEff === "persistent_effect" && maxEffectClass !== "self_config") {
        maxEffectClass = "persistent_effect";
      } else if (
        maxEffectClass !== "self_config" &&
        maxEffectClass !== "persistent_effect" &&
        EFFECT_CLASS_RANK[compEff] > EFFECT_CLASS_RANK[maxEffectClass]
      ) {
        maxEffectClass = compEff;
      }
      if (compVerdict.inProjectRoot === false && compDef.tier !== "read") {
        hasOutsideRootWrite = true;
      }
      if (compDef.reversibility === "irreversible") {
        hasIrreversible = true;
      }
    }
    if (reversibility === "irreversible") {
      hasIrreversible = true;
    }

    if (n.kind === "condition") {
      if (!n.condition) {
        throw new Error(`desugar ConditionNode '${n.id}' missing condition expression at [${formatSpan(nodeSpan)}]`);
      }
      const condErr = validateConditionExpr(n.condition);
      if (condErr) {
        throw new Error(`desugar ConditionNode '${n.id}' invalid condition: ${condErr} at [${formatSpan(nodeSpan)}]`);
      }
    }

    let desugaredBody: DesugaredGraph | undefined;
    if (n.kind === "loop") {
      const maxIter = assertPositiveSafeInt(
        n.maxIterations ?? caps.maxLoopIterations,
        `node(${n.id}).maxIterations`,
        nodeSpan,
      );
      if (!(maxIter <= caps.maxLoopIterations)) {
        throw new Error(
          `desugar LoopNode '${n.id}' maxIterations=${maxIter} exceeds cap ${caps.maxLoopIterations} at [${formatSpan(nodeSpan)}]`,
        );
      }
      const loopRetryProduct = parentMultiplier * maxIter;
      if (!(loopRetryProduct <= caps.maxRetryProduct)) {
        throw new Error(
          `desugar LoopNode '${n.id}' retry product ${loopRetryProduct} exceeds maxRetryProduct (${caps.maxRetryProduct}) at [${formatSpan(nodeSpan)}]`,
        );
      }
      maxRetryProduct = Math.max(maxRetryProduct, loopRetryProduct);
      totalRetryBudget += maxIter;
      if (!(totalRetryBudget <= caps.maxTotalRetry)) {
        throw new Error(
          `desugar totalRetryBudget ${totalRetryBudget} exceeds maxTotalRetry (${caps.maxTotalRetry}) at [${formatSpan(nodeSpan)}]`,
        );
      }

      if (n.terminationCondition) {
        const termErr = validateConditionExpr(n.terminationCondition);
        if (termErr) {
          throw new Error(`desugar LoopNode '${n.id}' terminationCondition invalid: ${termErr} at [${formatSpan(nodeSpan)}]`);
        }
      }

      if (n.bodyNodes && n.bodyNodes.length > 0) {
        if (!n.bodyEntryNodeId) {
          throw new Error(`desugar LoopNode '${n.id}' with bodyNodes requires bodyEntryNodeId at [${formatSpan(nodeSpan)}]`);
        }
        desugaredBody = desugarManifest(
          {
            id: `${manifest.id}::${n.id}`,
            version: manifest.version,
            tier: manifest.tier,
            profile: manifest.profile,
            entryNodeId: n.bodyEntryNodeId,
            nodes: n.bodyNodes,
            edges: n.bodyEdges ?? [],
            planEnvelope: manifest.planEnvelope,
            constraints: manifest.constraints,
            caps,
            sourceSpan: nodeSpan,
          },
          {
            ...opts,
            nestingDepth: currentDepth + 1,
            parentRetryMultiplier: loopRetryProduct,
            pathPrefix: `${pathId}.body`,
          },
        );
        maxRetryProduct = Math.max(maxRetryProduct, desugaredBody.maxRetryProduct);
        totalRetryBudget += desugaredBody.totalRetryBudget;
        if (!(totalRetryBudget <= caps.maxTotalRetry)) {
          throw new Error(
            `desugar totalRetryBudget ${totalRetryBudget} exceeds maxTotalRetry (${caps.maxTotalRetry}) at [${formatSpan(nodeSpan)}]`,
          );
        }
        for (const bodyTool of desugaredBody.planEnvelope.allowedTools) {
          if (registry.tools.has(bodyTool)) referencedTools.add(bodyTool);
        }
        if (!isValidDeclaredEffectClass(declared, desugaredBody.maxEffectClass)) {
          throw new Error(
            `desugar LoopNode '${n.id}' declaredEffectClass '${declared}' is incompatible with body maxEffectClass '${desugaredBody.maxEffectClass}' at [${formatSpan(nodeSpan)}]`,
          );
        }
        if (desugaredBody.hasIrreversible) hasIrreversible = true;
        if (desugaredBody.hasOutsideRootWrite) hasOutsideRootWrite = true;
      } else {
        hasModelNode = true;
      }
    }

    if (EFFECT_CLASS_RANK[declared] > EFFECT_CLASS_RANK[maxEffectClass]) {
      maxEffectClass = declared;
    }
    if (declared === "self_config") {
      maxEffectClass = "self_config";
    } else if (declared === "persistent_effect" && maxEffectClass !== "self_config") {
      maxEffectClass = "persistent_effect";
    }

    pathIdMap.set(n.id, pathId);
    pathIdMap.set(pathId, n.id);
    if (desugaredBody) {
      for (const [k, v] of desugaredBody.pathIdMap.entries()) {
        if (!pathIdMap.has(k)) pathIdMap.set(k, v);
      }
    }

    const hydratedSpec: GraphNodeSpec = { ...n, sourceSpan: nodeSpan };
    const instance = hydrateGraphNode(hydratedSpec);

    nodesMap.set(n.id, {
      id: n.id,
      pathId,
      kind: n.kind,
      declaredEffectClass: declared,
      effectiveEffectClass: registryEffective,
      reversibility,
      compensate: n.compensate,
      maxSurface: n.maxSurface,
      sourceSpan: nodeSpan,
      inProjectRoot,
      spec: hydratedSpec,
      instance,
      desugaredBody,
    });
  }

  if (!nodesMap.has(manifest.entryNodeId)) {
    throw new Error(`desugar entryNodeId '${manifest.entryNodeId}' does not exist in nodes at [${formatSpan(manifest.sourceSpan)}]`);
  }

  const edgesByFrom = new Map<string, GraphEdgeSpec[]>();
  for (const id of nodesMap.keys()) {
    edgesByFrom.set(id, []);
  }

  for (const edge of manifest.edges) {
    if (!nodesMap.has(edge.from)) {
      throw new Error(`desugar edge.from '${edge.from}' does not exist at [${formatSpan(edge.sourceSpan)}]`);
    }
    if (!nodesMap.has(edge.to)) {
      throw new Error(`desugar edge.to '${edge.to}' does not exist at [${formatSpan(edge.sourceSpan)}]`);
    }
    if (edge.isRepairEdge) {
      const rounds = assertPositiveSafeInt(
        edge.maxRepairRounds ?? caps.maxRepairRounds,
        `edge(${edge.from}->${edge.to}).maxRepairRounds`,
        edge.sourceSpan,
      );
      if (!(rounds <= caps.maxRepairRounds)) {
        throw new Error(
          `desugar repair edge (${edge.from}->${edge.to}) maxRepairRounds=${rounds} exceeds cap ${caps.maxRepairRounds} at [${formatSpan(edge.sourceSpan)}]`,
        );
      }
      const repairProduct = parentMultiplier * (rounds + 1);
      if (!(repairProduct <= caps.maxRetryProduct)) {
        throw new Error(
          `desugar repair edge (${edge.from}->${edge.to}) retry product ${repairProduct} exceeds maxRetryProduct (${caps.maxRetryProduct}) at [${formatSpan(edge.sourceSpan)}]`,
        );
      }
      maxRetryProduct = Math.max(maxRetryProduct, repairProduct);
      totalRetryBudget += rounds;
      if (!(totalRetryBudget <= caps.maxTotalRetry)) {
        throw new Error(
          `desugar totalRetryBudget ${totalRetryBudget} exceeds maxTotalRetry (${caps.maxTotalRetry}) at [${formatSpan(edge.sourceSpan)}]`,
        );
      }
    }
    const bucket = edgesByFrom.get(edge.from)!;
    bucket.push(edge);
    if (bucket.length > caps.maxFanout) {
      throw new Error(
        `desugar node '${edge.from}' outgoing edge count (${bucket.length}) exceeds maxFanout (${caps.maxFanout}) at [${formatSpan(edge.sourceSpan)}]`,
      );
    }
  }

  const reachable = new Set<string>();
  const queue: string[] = [manifest.entryNodeId];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (reachable.has(cur)) continue;
    reachable.add(cur);
    for (const e of edgesByFrom.get(cur) ?? []) {
      if (!reachable.has(e.to)) queue.push(e.to);
    }
  }
  for (const [id, node] of nodesMap.entries()) {
    if (!reachable.has(id)) {
      throw new Error(`desugar unreachable/disconnected node '${id}' at [${formatSpan(node.sourceSpan)}]`);
    }
  }

  let maxPathDepth = currentDepth;
  for (const n of nodesMap.values()) {
    if (n.desugaredBody) {
      maxPathDepth = Math.max(maxPathDepth, n.desugaredBody.maxPathDepth);
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const dfsNonRepair = (u: string, depth: number): void => {
    maxPathDepth = Math.max(maxPathDepth, depth);
    if (!(depth <= caps.maxDepth)) {
      const node = nodesMap.get(u);
      throw new Error(`desugar path depth ${depth} exceeds maxDepth (${caps.maxDepth}) at [${formatSpan(node?.sourceSpan)}]`);
    }
    visiting.add(u);
    for (const e of edgesByFrom.get(u) ?? []) {
      if (e.isRepairEdge) continue;
      if (visiting.has(e.to)) {
        throw new Error(
          `desugar illegal non-repair cycle detected on edge (${e.from} -> ${e.to}) at [${formatSpan(e.sourceSpan)}]`,
        );
      }
      if (!visited.has(e.to)) {
        dfsNonRepair(e.to, depth + 1);
      }
    }
    visiting.delete(u);
    visited.add(u);
  };
  dfsNonRepair(manifest.entryNodeId, currentDepth);
  for (const id of nodesMap.keys()) {
    if (!visited.has(id)) {
      dfsNonRepair(id, currentDepth);
    }
  }

  const repairEdges = manifest.edges.filter((e) => e.isRepairEdge);
  if (repairEdges.length > 1) {
    let combined = parentMultiplier;
    for (const re of repairEdges) {
      const r = re.maxRepairRounds ?? caps.maxRepairRounds;
      combined *= r + 1;
      if (!(combined <= caps.maxRetryProduct)) {
        throw new Error(
          `desugar combined repair retry product ${combined} exceeds maxRetryProduct (${caps.maxRetryProduct}) at [${formatSpan(re.sourceSpan)}]`,
        );
      }
    }
    maxRetryProduct = Math.max(maxRetryProduct, combined);
  }

  let defaultAllowedTools: string[];
  if (manifest.planEnvelope) {
    defaultAllowedTools = [...manifest.planEnvelope.allowedTools];
  } else if (hasModelNode) {
    // Envelope defaults come from registry metadata (#15c): read tools always; any other tool
    // only if it opts in with `autoGrant`, is not an always-ask class, and ranks within the plan.
    const allowedByRank = Array.from(registry.tools.entries())
      .filter(([name, def]) => {
        if (referencedTools.has(name)) return true;
        const toolEff = effectClassOf(def);
        if (toolEff === "read") return true;
        if (maxEffectClass === "read") return false;
        if (def.autoGrant !== true || ALWAYS_ASK_EFFECT_CLASSES.has(toolEff)) return false;
        return EFFECT_CLASS_RANK[toolEff] <= EFFECT_CLASS_RANK[maxEffectClass];
      })
      .map(([name]) => name);
    defaultAllowedTools = allowedByRank;
  } else {
    defaultAllowedTools = Array.from(referencedTools);
  }

  const defaultEnvelope: PlanEnvelope = manifest.planEnvelope ?? {
    allowedTools: defaultAllowedTools,
    maxEffectClass,
    allowOutsideRoot: !hasOutsideRootWrite ? false : true,
  };

  return {
    id: manifest.id,
    version: manifest.version,
    tier: manifest.tier ?? "direct",
    profile: manifest.profile ?? "coding",
    entryNodeId: manifest.entryNodeId,
    nodes: nodesMap,
    pathIdMap,
    edgesByFrom,
    allEdges: Object.freeze([...manifest.edges]),
    planEnvelope: defaultEnvelope,
    constraints: Object.freeze([...(manifest.constraints ?? [])]),
    caps,
    registrySnapshot,
    maxEffectClass,
    hasIrreversible,
    hasOutsideRootWrite,
    maxRetryProduct,
    totalRetryBudget,
    maxPathDepth,
  };
}
