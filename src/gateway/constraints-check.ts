import type { SqlDb as Database } from "../core/sqlite.ts";
import { projectedConstraints, projectedTouchedTargetHashes } from "../core/projections.ts";
import {
  containedIn,
  hashCanonicalPath,
  resolveInAllowedRoots,
  rootRealOf,
  type Reversibility,
  type ToolTier,
} from "../tools/contracts.ts";

export interface ConstraintSpec {
  id: string;
  noDestructive?: boolean;
  maxFiles?: number;
  allowedPaths?: readonly string[];
  projectRootOnly?: boolean;
}

export function getPinnedConstraints(db: Database, runId: string): ConstraintSpec[] {
  return projectedConstraints<ConstraintSpec>(db, runId);
}

export function mergeActiveConstraints(
  declared: readonly ConstraintSpec[] = [],
  db?: Database,
  runId?: string,
): ConstraintSpec[] {
  const active: ConstraintSpec[] = [...declared];
  if (db && runId) {
    for (const c of getPinnedConstraints(db, runId)) {
      if (!active.some((x) => x.id === c.id)) {
        active.push(c);
      }
    }
  }
  return active;
}

export function getTouchedTargetHashes(db: Database, runId: string): Set<string> {
  return projectedTouchedTargetHashes(db, runId);
}

export interface ConstraintCheckInput {
  tier: ToolTier;
  reversibility: Reversibility;
  existed: boolean;
  resolvedAbs: string | undefined;
  inProjectRoot: boolean;
  projectRoot: string;
  allowedRoots: readonly string[];
  db?: Database;
  runId?: string;
}

export function constraintDenyReason(
  active: readonly ConstraintSpec[],
  input: ConstraintCheckInput,
): string | null {
  for (const c of active) {
    if (c.projectRootOnly && !input.inProjectRoot) {
      return `constraint '${c.id}' requires project_root_only`;
    }
    if (c.noDestructive && input.tier !== "read") {
      if (input.reversibility === "irreversible" || input.existed) {
        return `constraint '${c.id}' (no_destructive) forbids overwriting existing file or irreversible action`;
      }
    }
    if (Array.isArray(c.allowedPaths) && input.resolvedAbs) {
      const rootReal = rootRealOf(input.projectRoot);
      const target = input.resolvedAbs;
      const matched = c.allowedPaths.some((allowedRel) => {
        if (!rootReal) return false;
        const allowedFull = resolveInAllowedRoots(input.projectRoot, input.allowedRoots, allowedRel);
        const prefix =
          allowedFull.status === "ok"
            ? allowedFull.abs
            : allowedFull.status === "missing"
              ? allowedFull.candidateAbs
              : null;
        return prefix ? containedIn(prefix, target) : false;
      });
      if (!matched) {
        return `constraint '${c.id}' allowedPaths excludes target`;
      }
    }
    if (typeof c.maxFiles === "number" && input.tier !== "read" && input.resolvedAbs) {
      const touched =
        input.db && input.runId ? getTouchedTargetHashes(input.db, input.runId) : new Set<string>();
      const candidateHash = hashCanonicalPath(input.resolvedAbs);
      if (!touched.has(candidateHash) && touched.size >= c.maxFiles) {
        return `constraint '${c.id}' max_files (${c.maxFiles}) exceeded`;
      }
    }
  }
  return null;
}
