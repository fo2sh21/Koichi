import type { SqlDb as Database } from "../core/sqlite.ts";
import { appendEvent, getRollbackIntervals, isSeqRolledBack, readRun, type Actor, type LogEvent } from "../core/event-log.ts";
import { defaultRegistry, type ToolRegistry } from "../tools/registry.ts";
import {
  ALWAYS_ASK_EFFECT_CLASSES,
  EFFECT_CLASS_RANK,
  containedIn,
  effectClassOf,
  hashCanonicalPath,
  isCriticalDeniedPath,
  isSecretPath,
  isSelfConfigPath,
  resolveInAllowedRoots,
  rootRealOf,
  schemaDenyReason,
  schemaIssueDetail,
  type EffectClass,
  type Reversibility,
} from "../tools/contracts.ts";

export type Mode = "plan" | "build";

export interface OutsideRootPolicy {
  allowedRoots: readonly string[];
  allowReads?: boolean;
}

export interface PlanEnvelope {
  allowedTools: readonly string[];
  maxEffectClass: EffectClass;
  allowOutsideRoot?: boolean;
}

export interface ConstraintSpec {
  id: string;
  noDestructive?: boolean;
  maxFiles?: number;
  allowedPaths?: readonly string[];
  projectRootOnly?: boolean;
}

export interface CheckOptions {
  mode: Mode;
  projectRoot: string;
  alwaysAllow?: boolean;
  db?: Database;
  runId?: string;
  outsideRootPolicy?: OutsideRootPolicy;
  planEnvelope?: PlanEnvelope;
  constraints?: readonly ConstraintSpec[];
  humanApprovalId?: string;
  amendmentApproved?: boolean;
  nodeReversibility?: Reversibility;
  stateDir?: string;
  harnessRoot?: string;
  /** The run's pinned tool registry (default: `defaultRegistry()`). */
  registry?: ToolRegistry;
}

export interface Verdict {
  verdict: "allow" | "deny" | "ask";
  reason: string;
  /** Debug only: zod's issue text when a schema failure (not the tool's own check) denied. */
  schemaDetail?: string;
  abs?: string;
  inProjectRoot?: boolean;
  matchedRootReal?: string;
  effectiveEffectClass?: EffectClass;
  reversibility?: Reversibility;
  askScope?: "outside_root" | "always_ask_class" | "irreversible" | "amendment";
  amendmentRequired?: boolean;
}

const MAX_TOOL_NAME = 256;

export function setAlwaysAllow(
  db: Database,
  runId: string,
  enabled: boolean,
  actor: Actor,
  scope = "outside_root",
): LogEvent {
  if (actor !== "user") {
    throw new Error(`setAlwaysAllow requires actor 'user', got '${actor}'`);
  }
  return appendEvent(
    db,
    runId,
    "policy.always_allow_changed",
    { enabled: Boolean(enabled), scope },
    { actor: "user" },
  );
}

export function getAlwaysAllow(db: Database, runId: string): boolean {
  const events = readRun(db, runId);
  let enabled = false;
  for (const e of events) {
    if (e.kind === "policy.always_allow_changed" && (e.actor === "user" || e.actor === "kernel")) {
      try {
        const parsed = JSON.parse(e.payload) as { enabled?: unknown };
        if (typeof parsed.enabled === "boolean") {
          enabled = parsed.enabled;
        }
      } catch {}
    }
  }
  return enabled;
}

export function getPinnedConstraints(db: Database, runId: string): ConstraintSpec[] {
  const events = readRun(db, runId);
  const byId = new Map<string, ConstraintSpec>();
  for (const e of events) {
    if (e.kind === "constraint.pinned" && e.actor === "kernel") {
      try {
        const parsed = JSON.parse(e.payload) as { constraint?: ConstraintSpec };
        if (parsed.constraint && typeof parsed.constraint.id === "string") {
          byId.set(parsed.constraint.id, parsed.constraint);
        }
      } catch {}
    }
  }
  return Array.from(byId.values());
}

export function getTouchedTargetHashes(db: Database, runId: string): Set<string> {
  const events = readRun(db, runId);
  const intervals = getRollbackIntervals(events);
  const hashes = new Set<string>();
  for (const e of events) {
    if (e.kind === "tool.result" && !isSeqRolledBack(e.seq, intervals)) {
      try {
        const p = JSON.parse(e.payload) as { ok?: boolean; targetHash?: string; tool?: string };
        if (p.ok === true && typeof p.targetHash === "string" && p.tool !== "read_file") {
          hashes.add(p.targetHash);
        }
      } catch {}
    }
  }
  return hashes;
}

export function check(tool: string, args: unknown, opts: CheckOptions): Verdict {
  if (typeof tool !== "string" || tool.length === 0 || tool.length > MAX_TOOL_NAME) {
    return { verdict: "deny", reason: "malformed tool name" };
  }
  const def = (opts.registry ?? defaultRegistry()).tools.get(tool);
  if (!def) {
    return { verdict: "deny", reason: `unknown tool: ${tool}` };
  }

  if (opts.mode === "plan" && def.tier !== "read") {
    return { verdict: "deny", reason: `${tool} is not read-tier (plan mode)` };
  }

  let alwaysAllow = false;
  if (opts.db && opts.runId) {
    alwaysAllow = getAlwaysAllow(opts.db, opts.runId);
  } else if (opts.alwaysAllow === true) {
    if (!opts.outsideRootPolicy) {
      return { verdict: "deny", reason: "always-allow requires kernel run state or explicit outsideRootPolicy" };
    }
    alwaysAllow = true;
  }

  const allowedRoots = opts.outsideRootPolicy?.allowedRoots ?? [];
  const allowOutsideReads = opts.outsideRootPolicy?.allowReads ?? false;

  let resolvedAbs: string | undefined;
  let inProjectRoot = true;
  let matchedRootReal: string | undefined;
  let existed = false;
  let effectiveEffectClass: EffectClass = effectClassOf(def);
  let reversibility: Reversibility = def.reversibility ?? "reversible";
  if (opts.nodeReversibility === "irreversible") {
    reversibility = "irreversible";
  } else if (opts.nodeReversibility === "compensable" && reversibility === "reversible") {
    reversibility = "compensable";
  }

  // The schema parse runs for every tool (#15a). It validates only: `args` passes on unchanged.
  // On failure the tool's own checks name the reason, so existing deny strings stay identical.
  const parsed = def.inputSchema.safeParse(args);

  if (def.resolve) {
    const r = def.resolve(args, opts.projectRoot, {
      allowedRoots,
      stateDir: opts.stateDir,
      harnessRoot: opts.harnessRoot,
    });
    if (!parsed.success) {
      const semantic = "reason" in r ? r.reason : null;
      return {
        verdict: "deny",
        reason: schemaDenyReason(parsed.error.issues, semantic),
        ...(semantic ? {} : { schemaDetail: schemaIssueDetail(parsed.error.issues) }),
      };
    }
    if ("reason" in r) {
      return { verdict: "deny", reason: r.reason };
    }
    resolvedAbs = r.abs;
    existed = Boolean(r.exists);
    if (r.effectiveEffectClass) {
      effectiveEffectClass = r.effectiveEffectClass;
    }
    const rExt = r as { inProjectRoot?: boolean; matchedRootReal?: string };
    if (typeof rExt.inProjectRoot === "boolean") {
      inProjectRoot = rExt.inProjectRoot;
    } else {
      const rootReal = rootRealOf(opts.projectRoot);
      inProjectRoot = rootReal ? containedIn(rootReal, r.abs) : false;
    }
    matchedRootReal = rExt.matchedRootReal ?? rootRealOf(opts.projectRoot) ?? undefined;
  } else {
    const declaredPathsReason = (): string | null => {
      for (const key of def.paths ?? []) {
        const v = (args as Record<string, unknown> | null)?.[key];
        if (typeof v !== "string" || v.length === 0) return "path must be a non-empty string";
        const r = resolveInAllowedRoots(opts.projectRoot, allowedRoots, v);
        if (r.status === "escape") return `path escapes project root: ${v}`;
        if (r.status === "missing" && def.tier === "read") return `path not found: ${v}`;
        if (r.status === "unreadable") return `path unreachable: ${v} (${r.detail})`;
        resolvedAbs = r.status === "ok" ? r.abs : r.candidateAbs;
        inProjectRoot = r.inProjectRoot;
        matchedRootReal = r.matchedRootReal;
        existed = r.status === "ok";
      }
      return def.validate(args, opts.projectRoot);
    };
    const err = declaredPathsReason();
    if (!parsed.success) {
      return {
        verdict: "deny",
        reason: schemaDenyReason(parsed.error.issues, err),
        ...(err ? {} : { schemaDetail: schemaIssueDetail(parsed.error.issues) }),
      };
    }
    if (err) return { verdict: "deny", reason: err };
  }

  if (resolvedAbs) {
    if (isCriticalDeniedPath(resolvedAbs)) {
      return { verdict: "deny", reason: `critical OS/user path denied: ${resolvedAbs}` };
    }
    if (isSecretPath(resolvedAbs, opts.stateDir)) {
      return { verdict: "deny", reason: "secret path refused" };
    }
    if (isSelfConfigPath(resolvedAbs, opts.harnessRoot)) {
      if (def.tier === "read") {
        return { verdict: "deny", reason: "self-config path refused for read" };
      }
      effectiveEffectClass = "self_config";
    }
  }

  const activeConstraints: ConstraintSpec[] = [...(opts.constraints ?? [])];
  if (opts.db && opts.runId) {
    for (const c of getPinnedConstraints(opts.db, opts.runId)) {
      if (!activeConstraints.some((x) => x.id === c.id)) {
        activeConstraints.push(c);
      }
    }
  }

  for (const c of activeConstraints) {
    if (c.projectRootOnly && !inProjectRoot) {
      return { verdict: "deny", reason: `constraint '${c.id}' requires project_root_only` };
    }
    if (c.noDestructive && def.tier !== "read") {
      if (reversibility === "irreversible" || existed) {
        return {
          verdict: "deny",
          reason: `constraint '${c.id}' (no_destructive) forbids overwriting existing file or irreversible action`,
        };
      }
    }
    if (Array.isArray(c.allowedPaths) && resolvedAbs) {
      const rootReal = rootRealOf(opts.projectRoot);
      const matched = c.allowedPaths.some((allowedRel) => {
        if (!rootReal) return false;
        const allowedFull = resolveInAllowedRoots(opts.projectRoot, allowedRoots, allowedRel);
        const prefix =
          allowedFull.status === "ok"
            ? allowedFull.abs
            : allowedFull.status === "missing"
              ? allowedFull.candidateAbs
              : null;
        return prefix ? containedIn(prefix, resolvedAbs!) : false;
      });
      if (!matched) {
        return { verdict: "deny", reason: `constraint '${c.id}' allowedPaths excludes target` };
      }
    }
    if (typeof c.maxFiles === "number" && def.tier !== "read" && resolvedAbs) {
      const touched = opts.db && opts.runId ? getTouchedTargetHashes(opts.db, opts.runId) : new Set<string>();
      const candidateHash = hashCanonicalPath(resolvedAbs);
      if (!touched.has(candidateHash) && touched.size >= c.maxFiles) {
        return {
          verdict: "deny",
          reason: `constraint '${c.id}' max_files (${c.maxFiles}) exceeded`,
        };
      }
    }
  }

  if (opts.planEnvelope) {
    const env = opts.planEnvelope;
    const toolAllowed = env.allowedTools.includes(tool);
    const rankAllowed = EFFECT_CLASS_RANK[effectiveEffectClass] <= EFFECT_CLASS_RANK[env.maxEffectClass];
    const stickyBlocked =
      (effectiveEffectClass === "self_config" && env.maxEffectClass !== "self_config") ||
      (effectiveEffectClass === "persistent_effect" && env.maxEffectClass !== "persistent_effect");
    const rootAllowed = inProjectRoot || env.allowOutsideRoot === true;

    if (!toolAllowed || !rankAllowed || stickyBlocked || !rootAllowed) {
      if (!opts.humanApprovalId && !opts.amendmentApproved) {
        return {
          verdict: "ask",
          reason: `proposal (${tool}, effect=${effectiveEffectClass}, inRoot=${inProjectRoot}) exceeds plan envelope`,
          abs: resolvedAbs,
          inProjectRoot,
          matchedRootReal,
          effectiveEffectClass,
          reversibility,
          askScope: "amendment",
          amendmentRequired: true,
        };
      }
    }
  }

  // Always-ask effect classes and irreversible actions must never be bypassed by alwaysAllow, otherwise a blanket outside-root toggle could silently authorize self_config or destructive actions.
  if (ALWAYS_ASK_EFFECT_CLASSES.has(effectiveEffectClass)) {
    if (!opts.humanApprovalId) {
      return {
        verdict: "ask",
        reason: `effect class '${effectiveEffectClass}' always requires explicit human approval`,
        abs: resolvedAbs,
        inProjectRoot,
        matchedRootReal,
        effectiveEffectClass,
        reversibility,
        askScope: "always_ask_class",
      };
    }
  }

  if (reversibility === "irreversible" && def.tier !== "read") {
    if (!opts.humanApprovalId) {
      return {
        verdict: "ask",
        reason: `irreversible tool '${tool}' requires explicit human approval`,
        abs: resolvedAbs,
        inProjectRoot,
        matchedRootReal,
        effectiveEffectClass,
        reversibility,
        askScope: "irreversible",
      };
    }
  }

  if (!inProjectRoot) {
    if (def.tier === "read") {
      if (!allowOutsideReads && !alwaysAllow && !opts.humanApprovalId) {
        return {
          verdict: "ask",
          reason: "outside-root read requires approval",
          abs: resolvedAbs,
          inProjectRoot,
          matchedRootReal,
          effectiveEffectClass,
          reversibility,
          askScope: "outside_root",
        };
      }
    } else {
      if (!alwaysAllow && !opts.humanApprovalId) {
        return {
          verdict: "ask",
          reason: "outside-root write requires approval",
          abs: resolvedAbs,
          inProjectRoot,
          matchedRootReal,
          effectiveEffectClass,
          reversibility,
          askScope: "outside_root",
        };
      }
    }
  }

  return {
    verdict: "allow",
    reason: def.tier === "read" ? "read-tier" : "build-tier",
    abs: resolvedAbs,
    inProjectRoot,
    matchedRootReal,
    effectiveEffectClass,
    reversibility,
  };
}
