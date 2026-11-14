import { Database } from "bun:sqlite";
import { appendEvent, finishRun, readRun, setRunStatus } from "../core/event-log.ts";
import { ALWAYS_ASK_EFFECT_CLASSES, EFFECT_CLASS_RANK, isValidDeclaredEffectClass, type EffectClass } from "../tools/contracts.ts";
import { getAlwaysAllow, getPinnedConstraints, getTouchedTargetHashes, type ConstraintSpec } from "../gateway/gateway.ts";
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
  opts: { approvePlan?: boolean; verifierHooks?: ReadonlyMap<string, HostVerifierFn> } = {},
): { status: "approved" } | { status: "paused"; reason: "awaiting-plan-approval"; summary: PlanApprovalSummary } | { status: "failed"; reason: string } {
  const parity = verifyRegistrySnapshotParity(graph.registrySnapshot, opts.verifierHooks);
  if (!parity.ok) {
    finishRun(db, runId, "run.failed", { reason: "registry_invalidated", detail: parity.reason }, "failed", {
      actor: "kernel",
    });
    return { status: "failed", reason: "registry_invalidated" };
  }

  let hasSelfOrPersistent =
    graph.maxEffectClass === "self_config" || graph.maxEffectClass === "persistent_effect";
  if (!hasSelfOrPersistent) {
    for (const n of graph.nodes.values()) {
      if (
        n.declaredEffectClass === "self_config" ||
        n.declaredEffectClass === "persistent_effect" ||
        n.effectiveEffectClass === "self_config" ||
        n.effectiveEffectClass === "persistent_effect"
      ) {
        hasSelfOrPersistent = true;
        break;
      }
    }
  }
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

  const alwaysAllow = getAlwaysAllow(db, runId);
  const needsApproval =
    ALWAYS_ASK_EFFECT_CLASSES.has(graph.maxEffectClass) ||
    graph.hasIrreversible ||
    (graph.hasOutsideRootWrite && !alwaysAllow);

  const summary = buildPlanApprovalSummary(graph);

  if (needsApproval && !opts.approvePlan) {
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
  verifierHooks?: ReadonlyMap<string, HostVerifierFn>,
): { ok: true } | { ok: false; reason: string } {
  const parity = verifyRegistrySnapshotParity(pinnedSnapshot, verifierHooks);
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

export function verifyStaticMaxSurface(
  declaredSurface: StaticMaxSurface | undefined,
  emittedGraph: DesugaredGraph,
): { ok: true } | { ok: false; reason: string } {
  if (!declaredSurface) {
    return { ok: false, reason: "node emitted a dynamic subgraph without declaring static maxSurface" };
  }
  if (emittedGraph.nodes.size > declaredSurface.maxNodes) {
    return {
      ok: false,
      reason: `emitted subgraph node count (${emittedGraph.nodes.size}) exceeds maxSurface.maxNodes (${declaredSurface.maxNodes})`,
    };
  }
  if (emittedGraph.allEdges.length > declaredSurface.maxEdges) {
    return {
      ok: false,
      reason: `emitted subgraph edge count (${emittedGraph.allEdges.length}) exceeds maxSurface.maxEdges (${declaredSurface.maxEdges})`,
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
  const allowedSet = new Set(declaredSurface.allowedTools);
  for (const t of emittedGraph.planEnvelope.allowedTools) {
    if (!allowedSet.has(t)) {
      return {
        ok: false,
        reason: `emitted subgraph tool '${t}' is outside maxSurface.allowedTools`,
      };
    }
  }
  for (const n of emittedGraph.nodes.values()) {
    if (n.spec.tool && !allowedSet.has(n.spec.tool)) {
      return {
        ok: false,
        reason: `emitted subgraph node '${n.id}' uses tool '${n.spec.tool}' outside maxSurface.allowedTools`,
      };
    }
  }
  return { ok: true };
}

export interface CompactedContextSummary {
  summary: string;
  pinnedConstraints: ConstraintSpec[];
  modifiedFileHashes: string[];
  activeVerifierErrors: string[];
}

export function compactContext(db: Database, runId: string, summary: string): CompactedContextSummary {
  const pinnedConstraints = getPinnedConstraints(db, runId);
  const modifiedFileHashes = Array.from(getTouchedTargetHashes(db, runId));
  const events = readRun(db, runId);
  const activeVerifierErrors: string[] = [];
  for (const e of events) {
    if (e.kind === "verifier.failed") {
      try {
        const p = JSON.parse(e.payload) as { reason?: string };
        if (typeof p.reason === "string") activeVerifierErrors.push(p.reason);
      } catch {}
    } else if (e.kind === "verifier.passed") {
      activeVerifierErrors.length = 0;
    }
  }
  const payload: CompactedContextSummary = {
    summary,
    pinnedConstraints,
    modifiedFileHashes,
    activeVerifierErrors,
  };
  appendEvent(db, runId, "context.compact", payload, { actor: "kernel" });
  return payload;
}
