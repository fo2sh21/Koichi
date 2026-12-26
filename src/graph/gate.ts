import type { SqlDb as Database } from "../core/sqlite.ts";
import { appendEvent, finishRun, getRollbackIntervals, isSeqRolledBack, readRun, setRunStatus, type LogEvent } from "../core/event-log.ts";
import { ALWAYS_ASK_EFFECT_CLASSES, EFFECT_CLASS_RANK, isValidDeclaredEffectClass, type EffectClass } from "../tools/contracts.ts";
import { allowedToolsIncludes, getPinnedConstraints, getTouchedTargetHashes, type ConstraintSpec } from "../gateway/gateway.ts";
import { defaultRegistry, type ToolRegistry } from "../tools/registry.ts";
import { runAlwaysAllow } from "../gateway/grants.ts";
import { verifyRegistrySnapshotParity, type DesugaredGraph, type RegistrySnapshot } from "./desugar.ts";
import type { HostVerifierFn } from "./verifier.ts";
import type { StaticMaxSurface } from "./nodes.ts";

export interface PlanApprovalSummary {
  planId: string;
  version: string;
  declaredCapabilities: readonly string[];
  maxEffectClass: EffectClass;
  hasIrreversible: boolean;
  hasOutsideRootWrite: boolean;
  maxSurface: {
    nodeCount: number;
    edgeCount: number;
    maxRetryProduct: number;
  };
  constraints: readonly ConstraintSpec[];
  registrySnapshotHash: string;
}

export function buildPlanApprovalSummary(graph: DesugaredGraph): PlanApprovalSummary {
  return {
    planId: graph.id,
    version: graph.version,
    declaredCapabilities: graph.planEnvelope.allowedTools,
    maxEffectClass: graph.maxEffectClass,
    hasIrreversible: graph.hasIrreversible,
    hasOutsideRootWrite: graph.hasOutsideRootWrite,
    maxSurface: {
      nodeCount: graph.nodes.size,
      edgeCount: graph.allEdges.length,
      maxRetryProduct: graph.maxRetryProduct,
    },
    constraints: graph.constraints,
    registrySnapshotHash: graph.registrySnapshot.snapshotHash,
  };
}

export function pinInitialConstraints(
  db: Database,
  runId: string,
  constraints: readonly ConstraintSpec[],
): void {
  for (const c of constraints) {
    appendEvent(db, runId, "constraint.pinned", { constraint: c }, { actor: "kernel" });
  }
}

export function evaluatePlanGate(
  db: Database,
  runId: string,
  graph: DesugaredGraph,
  opts: { approvePlan?: boolean; /** Every call is still judged when it runs, so the plan needs no yes of its own. */ judgeAtCall?: boolean; verifierHooks?: ReadonlyMap<string, HostVerifierFn>; registry: ToolRegistry },
): { status: "approved" } | { status: "paused"; reason: "awaiting-plan-approval"; summary: PlanApprovalSummary } | { status: "failed"; reason: string } {
  const parity = verifyRegistrySnapshotParity(graph.registrySnapshot, opts.verifierHooks, opts.registry);
  if (!parity.ok) {
    finishRun(db, runId, "run.failed", { reason: "registry_invalidated", detail: parity.reason }, "failed", {
      actor: "kernel",
    });
    return { status: "failed", reason: "registry_invalidated" };
  }

  const isSelfOrPersistent = (ec?: string): boolean => ec === "self_config" || ec === "persistent_effect";
  const graphHasSelfOrPersistent = (g: typeof graph): boolean => {
    if (isSelfOrPersistent(g.maxEffectClass)) return true;
    for (const n of g.nodes.values()) {
      if (
        isSelfOrPersistent(n.declaredEffectClass) ||
        isSelfOrPersistent(n.effectiveEffectClass) ||
        isSelfOrPersistent(n.spec.maxSurface?.maxEffectClass)
      ) {
        return true;
      }
      if (n.desugaredBody && graphHasSelfOrPersistent(n.desugaredBody)) {
        return true;
      }
    }
    return false;
  };
  const hasSelfOrPersistent = graphHasSelfOrPersistent(graph);
  if (graph.tier === "auto" && hasSelfOrPersistent) {
    finishRun(
      db,
      runId,
      "run.failed",
      {
        reason: "self_config_blocked",
        detail: "unattended auto tier forbids self_config and persistent_effect",
      },
      "failed",
      { actor: "kernel" },
    );
    return { status: "failed", reason: "self_config_blocked" };
  }

  const alwaysAllow = runAlwaysAllow(db, runId, opts.registry.version);
  const needsApproval =
    ALWAYS_ASK_EFFECT_CLASSES.has(graph.maxEffectClass) ||
    graph.hasIrreversible ||
    (graph.hasOutsideRootWrite && !alwaysAllow);

  const summary = buildPlanApprovalSummary(graph);

  if (needsApproval && !opts.approvePlan && !opts.judgeAtCall) {
    finishRun(
      db,
      runId,
      "run.paused",
      {
        reason: "awaiting-plan-approval",
        summary,
      },
      "paused",
      { actor: "kernel" },
    );
    return { status: "paused", reason: "awaiting-plan-approval", summary };
  }

  setRunStatus(db, runId, "approved", opts.approvePlan ? "user" : "kernel");
  return { status: "approved" };
}

export function commitPlanApprovalFromPause(
  db: Database,
  runId: string,
  pinnedSnapshot: RegistrySnapshot,
  verifierHooks: ReadonlyMap<string, HostVerifierFn> | undefined,
  registry: ToolRegistry,
  usedTools?: Iterable<string>,
): { ok: true } | { ok: false; reason: string } {
  const parity = verifyRegistrySnapshotParity(pinnedSnapshot, verifierHooks, registry, usedTools);
  if (!parity.ok) {
    finishRun(db, runId, "run.failed", { reason: "registry_invalidated", detail: parity.reason }, "failed", {
      actor: "kernel",
    });
    return { ok: false, reason: "registry_invalidated" };
  }
  setRunStatus(db, runId, "approved", "user");
  return { ok: true };
}

export function validateConstraintNarrowing(
  oldConstraints: readonly ConstraintSpec[],
  newConstraints: readonly ConstraintSpec[],
): { ok: true } | { ok: false; reason: string } {
  const newById = new Map(newConstraints.map((c) => [c.id, c]));
  for (const oldC of oldConstraints) {
    const newC = newById.get(oldC.id);
    if (!newC) {
      return { ok: false, reason: `constraint_removed: pinned constraint '${oldC.id}' was dropped` };
    }
    if (oldC.noDestructive && !newC.noDestructive) {
      return { ok: false, reason: `constraint_removed: '${oldC.id}' dropped noDestructive` };
    }
    if (oldC.projectRootOnly && !newC.projectRootOnly) {
      return { ok: false, reason: `constraint_removed: '${oldC.id}' dropped projectRootOnly` };
    }
    if (typeof oldC.maxFiles === "number") {
      if (typeof newC.maxFiles !== "number" || newC.maxFiles > oldC.maxFiles) {
        return {
          ok: false,
          reason: `constraint_removed: '${oldC.id}' widened maxFiles from ${oldC.maxFiles} to ${String(newC.maxFiles)}`,
        };
      }
    }
    if (Array.isArray(oldC.allowedPaths)) {
      if (!Array.isArray(newC.allowedPaths)) {
        return { ok: false, reason: `constraint_removed: '${oldC.id}' removed allowedPaths restriction` };
      }
      const oldSet = new Set(oldC.allowedPaths);
      for (const p of newC.allowedPaths) {
        if (!oldSet.has(p)) {
          return {
            ok: false,
            reason: `constraint_removed: '${oldC.id}' added out-of-set path '${p}' to allowedPaths`,
          };
        }
      }
    }
  }
  return { ok: true };
}

/** An amendment may add or tighten constraints; overlaid on the pinned set, none may be dropped or widened. */
export function validateAmendmentConstraints(
  pinned: readonly ConstraintSpec[],
  amended: readonly ConstraintSpec[],
): { ok: true } | { ok: false; reason: string } {
  const amendedById = new Map(amended.map((c) => [c.id, c]));
  return validateConstraintNarrowing(
    pinned,
    pinned.map((c) => amendedById.get(c.id) ?? c),
  );
}

export function verifyStaticMaxSurface(
  declaredSurface: StaticMaxSurface | undefined,
  emittedGraph: DesugaredGraph,
  isMcpTool: (name: string) => boolean = () => false,
): { ok: true } | { ok: false; reason: string } {
  if (!declaredSurface) {
    return { ok: false, reason: "node emitted a dynamic subgraph without declaring static maxSurface" };
  }
  const countTotals = (g: DesugaredGraph): { nodes: number; edges: number } => {
    let nodes = g.nodes.size;
    let edges = g.allEdges.length;
    for (const n of g.nodes.values()) {
      if (n.desugaredBody) {
        const sub = countTotals(n.desugaredBody);
        nodes += sub.nodes;
        edges += sub.edges;
      }
    }
    return { nodes, edges };
  };
  const totals = countTotals(emittedGraph);
  if (totals.nodes > declaredSurface.maxNodes) {
    return {
      ok: false,
      reason: `emitted subgraph node count (${totals.nodes}) exceeds maxSurface.maxNodes (${declaredSurface.maxNodes})`,
    };
  }
  if (totals.edges > declaredSurface.maxEdges) {
    return {
      ok: false,
      reason: `emitted subgraph edge count (${totals.edges}) exceeds maxSurface.maxEdges (${declaredSurface.maxEdges})`,
    };
  }
  if (emittedGraph.maxPathDepth > declaredSurface.maxDepth) {
    return {
      ok: false,
      reason: `emitted subgraph depth (${emittedGraph.maxPathDepth}) exceeds maxSurface.maxDepth (${declaredSurface.maxDepth})`,
    };
  }
  if (!isValidDeclaredEffectClass(declaredSurface.maxEffectClass, emittedGraph.maxEffectClass)) {
    return {
      ok: false,
      reason: `emitted subgraph maxEffectClass (${emittedGraph.maxEffectClass}) exceeds maxSurface.maxEffectClass (${declaredSurface.maxEffectClass})`,
    };
  }
  if (emittedGraph.hasOutsideRootWrite && !declaredSurface.allowOutsideRoot) {
    return {
      ok: false,
      reason: `emitted subgraph performs outside-root write not permitted by maxSurface.allowOutsideRoot`,
    };
  }
  const isAllowed = (t: string): boolean => allowedToolsIncludes(declaredSurface.allowedTools, t, isMcpTool(t));
  for (const t of emittedGraph.planEnvelope.allowedTools) {
    if (!isAllowed(t)) {
      return {
        ok: false,
        reason: `emitted subgraph tool '${t}' is outside maxSurface.allowedTools`,
      };
    }
  }
  const findViolationInGraph = (g: DesugaredGraph): string | null => {
    for (const n of g.nodes.values()) {
      if (n.spec.tool && !isAllowed(n.spec.tool)) {
        return `emitted subgraph node '${n.id}' uses tool '${n.spec.tool}' outside maxSurface.allowedTools`;
      }
      if (n.spec.compensate?.tool && !isAllowed(n.spec.compensate.tool)) {
        return `emitted subgraph node '${n.id}' uses compensate '${n.spec.compensate.tool}' outside maxSurface.allowedTools`;
      }
      if (n.spec.maxSurface) {
        const cs = n.spec.maxSurface;
        if (cs.maxNodes > declaredSurface.maxNodes) {
          return `emitted subgraph node '${n.id}' maxSurface.maxNodes (${cs.maxNodes}) exceeds parent maxSurface.maxNodes (${declaredSurface.maxNodes})`;
        }
        if (cs.maxEdges > declaredSurface.maxEdges) {
          return `emitted subgraph node '${n.id}' maxSurface.maxEdges (${cs.maxEdges}) exceeds parent maxSurface.maxEdges (${declaredSurface.maxEdges})`;
        }
        if (cs.maxDepth > declaredSurface.maxDepth) {
          return `emitted subgraph node '${n.id}' maxSurface.maxDepth (${cs.maxDepth}) exceeds parent maxSurface.maxDepth (${declaredSurface.maxDepth})`;
        }
        if (!isValidDeclaredEffectClass(declaredSurface.maxEffectClass, cs.maxEffectClass)) {
          return `emitted subgraph node '${n.id}' maxSurface.maxEffectClass (${cs.maxEffectClass}) exceeds parent maxSurface.maxEffectClass (${declaredSurface.maxEffectClass})`;
        }
        if (cs.allowOutsideRoot && !declaredSurface.allowOutsideRoot) {
          return `emitted subgraph node '${n.id}' maxSurface.allowOutsideRoot exceeds parent maxSurface.allowOutsideRoot`;
        }
        for (const t of cs.allowedTools) {
          if (!isAllowed(t)) {
            return `emitted subgraph node '${n.id}' maxSurface tool '${t}' is outside parent maxSurface.allowedTools`;
          }
        }
      }
      if (n.desugaredBody) {
        const nested = findViolationInGraph(n.desugaredBody);
        if (nested) return nested;
      }
    }
    return null;
  };
  const violation = findViolationInGraph(emittedGraph);
  if (violation) {
    return { ok: false, reason: violation };
  }
  return { ok: true };
}

export interface CompactedContextSummary {
  summary: string;
  pinnedConstraints: ConstraintSpec[];
  modifiedFileHashes: string[];
  activeVerifierErrors: string[];
}

export function activeVerifierErrors(events: readonly LogEvent[]): string[] {
  const intervals = getRollbackIntervals(events);
  const errorsByTarget = new Map<string, string[]>();
  const verifierEventKey = (p: { targetNodeId?: unknown; nodeId?: unknown }): string =>
    typeof p.targetNodeId === "string" ? p.targetNodeId : typeof p.nodeId === "string" ? p.nodeId : "";
  for (const e of events) {
    if ((e.kind !== "verifier.failed" && e.kind !== "verifier.passed") || isSeqRolledBack(e.seq, intervals)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(e.payload);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const p = parsed as { reason?: unknown; targetNodeId?: unknown; nodeId?: unknown };
    const key = verifierEventKey(p);
    if (e.kind === "verifier.failed") {
      if (typeof p.reason === "string") {
        const list = errorsByTarget.get(key);
        if (list) list.push(p.reason);
        else errorsByTarget.set(key, [p.reason]);
      }
    } else {
      errorsByTarget.delete(key);
    }
  }
  return Array.from(errorsByTarget.values()).flat();
}

export function compactContext(db: Database, runId: string, summary: string): CompactedContextSummary {
  const pinnedConstraints = getPinnedConstraints(db, runId);
  const modifiedFileHashes = Array.from(getTouchedTargetHashes(db, runId));
  const payload: CompactedContextSummary = {
    summary,
    pinnedConstraints,
    modifiedFileHashes,
    activeVerifierErrors: activeVerifierErrors(readRun(db, runId)),
  };
  appendEvent(db, runId, "context.compact", payload, { actor: "kernel" });
  return payload;
}
