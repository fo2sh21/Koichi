import type { SqlDb as Database } from "../core/sqlite.ts";
import { matchApprovalRule, type RuleTarget } from "./approvals.ts";
import { closeAppNeedsAsk } from "../tools/run_cmd/close-app.ts";
import { relativeForward } from "../tools/search_common.ts";
import { projectedAlwaysAllow } from "../core/projections.ts";
import { defaultRegistry } from "../tools/registry.ts";
import {
  constraintDenyReason,
  mergeActiveConstraints,
} from "./constraints-check.ts";
import {
  ALWAYS_ASK_EFFECT_CLASSES,
  EFFECT_CLASS_RANK,
  containedIn,
  effectClassOf,
  isCriticalDeniedPath,
  isDotGitWritePath,
  isSecretPath,
  isSelfConfigWritePath,
  resolveInAllowedRoots,
  rootRealOf,
  schemaDenyReason,
  schemaIssueDetail,
  type EffectClass,
  type Classification,
  type Reversibility,
} from "../tools/contracts.ts";
import { classifyContext, finalClassification, runClassify } from "./classify.ts";
import { argHash, deniedHash, runAllowAll } from "./grants.ts";
import { matchingGrant, matchingPolicyGrant } from "./grant-match.ts";
import { planCarveRoot } from "./plan-carve.ts";
import { readBeforeWriteReason } from "../tools/read-set.ts";

export type { CheckOptions, Mode, OutsideRootPolicy, PlanEnvelope, Verdict } from "./chain-types.ts";
import type { CheckOptions, Verdict } from "./chain-types.ts";

const MAX_TOOL_NAME = 256;
const ALLOW_ALL = "allow-all";
const AUTO_TIER = "auto-tier";

export function getAlwaysAllow(db: Database, runId: string): boolean {
  return projectedAlwaysAllow(db, runId);
}

export function check(tool: string, args: unknown, opts: CheckOptions): Verdict {
  if (typeof tool !== "string" || tool.length === 0 || tool.length > MAX_TOOL_NAME) {
    return { verdict: "deny", reason: "malformed tool name" };
  }
  const def = (opts.registry ?? defaultRegistry()).tools.get(tool);
  if (!def) {
    return { verdict: "deny", reason: `unknown tool: ${tool}` };
  }

  const planDeny: Verdict = { verdict: "deny", reason: `${tool} is not read-tier (plan mode)` };
  const planWrite = opts.mode === "plan" && def.tier !== "read";
  const planCarve = planWrite ? planCarveRoot(opts.stateDir, opts.runId, args) : undefined;
  if (planWrite && !planCarve && !def.classify) return planDeny;

  let alwaysAllow = false;
  let allowAll = false;
  if (opts.db && opts.runId) {
    allowAll = runAllowAll(opts.db, opts.runId, (opts.registry ?? defaultRegistry()).version);
    // The old per-run flag only ever meant outside-root reads and writes; old paused runs must not gain the wider bypass.
    alwaysAllow = allowAll || projectedAlwaysAllow(opts.db, opts.runId);
  } else if (opts.alwaysAllow === true) {
    if (!opts.outsideRootPolicy) {
      return { verdict: "deny", reason: "always-allow requires kernel run state or explicit outsideRootPolicy" };
    }
    alwaysAllow = true;
    allowAll = true;
  }

  const allowedRoots = planCarve ? [planCarve] : (opts.outsideRootPolicy?.allowedRoots ?? []);
  const stateDir = planCarve ? undefined : opts.stateDir;
  const allowOutsideReads = opts.outsideRootPolicy?.allowReads ?? false;

  let resolvedAbs: string | undefined;
  let inProjectRoot = true;
  let matchedRootReal: string | undefined;
  let existed = false;
  let effectiveEffectClass: EffectClass = effectClassOf(def);
  let baseClassification: Classification | undefined;
  let reversibility: Reversibility = def.reversibility ?? "reversible";
  if (opts.nodeReversibility === "irreversible") {
    reversibility = "irreversible";
  } else if (opts.nodeReversibility === "compensable" && reversibility === "reversible") {
    reversibility = "compensable";
  }

  // Validate only, never transform: `args` must reach the tool unchanged.
  const parsed = def.inputSchema.safeParse(args);

  if (def.resolve) {
    const r = def.resolve(args, opts.projectRoot, {
      allowedRoots,
      stateDir,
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
    if (def.classify) {
      const out = runClassify(
        def,
        args,
        classifyContext(opts.projectRoot, { stateDir, harnessRoot: opts.harnessRoot, allowedRoots }, r.abs),
      );
      if ("denyReason" in out) return { verdict: "deny", reason: out.denyReason };
      baseClassification = out.classification;
      effectiveEffectClass = out.classification.effectClass;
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
    if (def.classify) {
      const out = runClassify(
        def,
        args,
        classifyContext(opts.projectRoot, { stateDir, harnessRoot: opts.harnessRoot, allowedRoots }, resolvedAbs),
      );
      if ("denyReason" in out) return { verdict: "deny", reason: out.denyReason };
      baseClassification = out.classification;
      effectiveEffectClass = out.classification.effectClass;
    }
  }

  if (planWrite && !(planCarve ? effectiveEffectClass === "file_write" : baseClassification?.readOnly === true)) return planDeny;

  let ruleTarget: RuleTarget = {};
  if (resolvedAbs) {
    if (isCriticalDeniedPath(resolvedAbs)) {
      return { verdict: "deny", reason: `critical OS/user path denied: ${resolvedAbs}` };
    }
    const projectReal = rootRealOf(opts.projectRoot);
    const harnessReal = opts.harnessRoot ? rootRealOf(opts.harnessRoot) : null;
    ruleTarget = {
      ...(inProjectRoot && projectReal ? { rel: relativeForward(resolvedAbs, projectReal) } : {}),
      harnessFile: harnessReal ? containedIn(harnessReal, resolvedAbs) : false,
    };
    if (isSecretPath(resolvedAbs, stateDir)) {
      return { verdict: "deny", reason: "secret path refused" };
    }
    if (isSelfConfigWritePath(resolvedAbs, opts.harnessRoot)) {
      if (def.tier !== "read") {
        effectiveEffectClass = "self_config";
      }
    } else if (def.tier !== "read" && isDotGitWritePath(resolvedAbs)) {
      effectiveEffectClass = "self_config";
    }
    if (tool === "run_cmd" && def.tier !== "read" && closeAppNeedsAsk(args, opts.db, opts.runId)) {
      effectiveEffectClass = "persistent_effect";
    }
  }

  const constraintDeny = constraintDenyReason(
    mergeActiveConstraints(opts.constraints, opts.db, opts.runId),
    {
      tier: def.tier,
      reversibility,
      existed,
      resolvedAbs,
      inProjectRoot,
      projectRoot: opts.projectRoot,
      allowedRoots,
      ...(opts.db !== undefined ? { db: opts.db } : {}),
      ...(opts.runId !== undefined ? { runId: opts.runId } : {}),
    },
  );
  if (constraintDeny) {
    return { verdict: "deny", reason: constraintDeny };
  }
  if (opts.readSet && (tool === "edit_file" || tool === "write_file" || tool === "hashline_edit") && resolvedAbs) {
    const rawPath = (args as { path?: unknown } | null)?.path;
    const reason = readBeforeWriteReason(
      opts.readSet,
      tool,
      typeof rawPath === "string" ? rawPath : "",
      resolvedAbs,
      existed,
    );
    if (reason) return { verdict: "deny", reason };
  }
  if (opts.db && opts.runId) {
    const seenClassification = finalClassification(def, baseClassification, effectiveEffectClass);
    if (deniedHash(opts.db, opts.runId, seenClassification.grantKey, argHash(tool, args))) {
      return { verdict: "deny", reason: "denied earlier in this run with the same arguments", classification: seenClassification };
    }
  }

  const approvalRule = matchApprovalRule(opts.approvalsAllow, tool, effectiveEffectClass, inProjectRoot, ruleTarget);
  let autoApprovedBy: string | undefined;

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
        if (allowAll) {
          autoApprovedBy = ALLOW_ALL;
        } else if (approvalRule === null) {
          return {
            verdict: "ask",
            reason: `proposal (${tool}, effect=${effectiveEffectClass}, inRoot=${inProjectRoot}) exceeds plan envelope`,
            abs: resolvedAbs,
            inProjectRoot,
            matchedRootReal,
            effectiveEffectClass,
            classification: finalClassification(def, baseClassification, effectiveEffectClass),
            reversibility,
            askScope: "amendment",
            amendmentRequired: true,
          };
        } else {
          autoApprovedBy = approvalRule;
        }
      }
    }
  }

  const autoTierGrant =
    opts.autoTier === true &&
    inProjectRoot &&
    effectiveEffectClass !== "self_config" &&
    effectiveEffectClass !== "persistent_effect";

  const webGet = effectiveEffectClass === "network_call" && baseClassification?.readOnly === true;
  if (ALWAYS_ASK_EFFECT_CLASSES.has(effectiveEffectClass) && !webGet) {
    if (!opts.humanApprovalId) {
      if (allowAll) {
        autoApprovedBy = ALLOW_ALL;
      } else if (approvalRule === null && autoTierGrant) {
        autoApprovedBy = AUTO_TIER;
      } else if (approvalRule === null) {
        return {
          verdict: "ask",
          reason: `effect class '${effectiveEffectClass}' always requires explicit human approval`,
          abs: resolvedAbs,
          inProjectRoot,
          matchedRootReal,
          effectiveEffectClass,
          classification: finalClassification(def, baseClassification, effectiveEffectClass),
          reversibility,
          askScope: "always_ask_class",
        };
      } else {
        autoApprovedBy = approvalRule;
      }
    }
  }

  if (reversibility === "irreversible" && def.tier !== "read") {
    if (allowAll && !opts.humanApprovalId) {
      autoApprovedBy = ALLOW_ALL;
    } else if (autoTierGrant && !opts.humanApprovalId) {
      autoApprovedBy = AUTO_TIER;
    } else if (!opts.humanApprovalId) {
      return {
        verdict: "ask",
        reason: `irreversible tool '${tool}' requires explicit human approval`,
        abs: resolvedAbs,
        inProjectRoot,
        matchedRootReal,
        effectiveEffectClass,
        classification: finalClassification(def, baseClassification, effectiveEffectClass),
        reversibility,
        askScope: "irreversible",
      };
    }
  }

  const grantAllow = (
    source: { grantEventId: number } | { policyGrant: { sha256: string; index: number } },
    classification: Classification,
    reason: "read-tier" | "build-tier",
  ): Verdict => ({
    verdict: "allow",
    reason,
    abs: resolvedAbs,
    inProjectRoot,
    matchedRootReal,
    effectiveEffectClass,
    classification,
    reversibility,
    ...(autoApprovedBy ? { autoApprovedBy } : {}),
    ...source,
  });

  const grantSource = (classification: Classification) => {
    const granted = opts.db && opts.runId ? matchingGrant(opts.db, opts.runId, opts.registry, tool, args, classification) : undefined;
    if (granted) return { grantEventId: granted.eventId };
    const index = opts.projectGrants ? matchingPolicyGrant(opts.projectGrants.grants, tool, args, classification) : undefined;
    return index === undefined ? undefined : { policyGrant: { sha256: opts.projectGrants!.sha256, index } };
  };

  if (!inProjectRoot && !planCarve) {
    if (def.tier === "read") {
      if (!allowOutsideReads && !alwaysAllow && !opts.humanApprovalId) {
        const classification = finalClassification(def, baseClassification, effectiveEffectClass);
        const source = grantSource(classification);
        if (source) return grantAllow(source, classification, "read-tier");
        return {
          verdict: "ask",
          reason: "outside-root read requires approval",
          abs: resolvedAbs,
          inProjectRoot,
          matchedRootReal,
          effectiveEffectClass,
          classification,
          reversibility,
          askScope: "outside_root",
        };
      }
    } else {
      if (!alwaysAllow && !opts.humanApprovalId) {
        const classification = finalClassification(def, baseClassification, effectiveEffectClass);
        const source = grantSource(classification);
        if (source) return grantAllow(source, classification, "build-tier");
        return {
          verdict: "ask",
          reason: "outside-root write requires approval",
          abs: resolvedAbs,
          inProjectRoot,
          matchedRootReal,
          effectiveEffectClass,
          classification,
          reversibility,
          askScope: "outside_root",
        };
      }
    }
  }

  if (inProjectRoot && !planCarve) {
    const writeClassification = finalClassification(def, baseClassification, effectiveEffectClass);
    if (writeClassification.outsideWrite && !alwaysAllow && !opts.humanApprovalId) {
      const source = grantSource(writeClassification);
      if (source) return grantAllow(source, writeClassification, def.tier === "read" ? "read-tier" : "build-tier");
      return {
        verdict: "ask",
        reason: "outside-root write requires approval",
        abs: resolvedAbs,
        inProjectRoot,
        matchedRootReal,
        effectiveEffectClass,
        classification: writeClassification,
        reversibility,
        askScope: "outside_root",
      };
    }
  }

  return {
    verdict: "allow",
    reason: def.tier === "read" ? "read-tier" : "build-tier",
    abs: resolvedAbs,
    inProjectRoot,
    matchedRootReal,
    effectiveEffectClass,
    classification: finalClassification(def, baseClassification, effectiveEffectClass),
    reversibility,
    ...(autoApprovedBy ? { autoApprovedBy } : {}),
    ...(planCarve ? { planCarve } : {}),
  };
}
