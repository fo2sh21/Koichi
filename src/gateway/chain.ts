import { withPathMemo } from "../tools/path-memo.ts";
import { inExtraRoot } from "../tools/paths.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import { matchApprovalRule, type RuleTarget } from "./approvals.ts";
import { closeAppNeedsAsk } from "../tools/run_cmd/close-app.ts";
import { relativeForward } from "../tools/search_common.ts";
import { projectedAlwaysAllow } from "../core/projections.ts";
import { getTool } from "../tools/registry.ts";
import {
  constraintDenyReason,
  mergeActiveConstraints,
} from "./constraints-check.ts";
import {
  containedIn,
  effectClassOf,
  isCriticalDeniedPath,
  isDotGitWritePath,
  isFilesystemRootReal,
  isPolicyWritePath,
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
import { argHash, deniedHash, denialNote, denialReason, runAllowAll } from "./grants.ts";
import { planCarveRoot } from "./plan-carve.ts";
import { readBeforeWriteReason } from "../tools/read-set.ts";
import { allowedToolsIncludes, decidePlanEnvelope } from "./plan-envelope-check.ts";
import type { GrantAllowInput } from "./grant-verdict.ts";
import { ALLOW_ALL, AUTO_TIER, runModeAsks } from "./mode-asks.ts";
import { argsRepeatResults } from "./review/untrusted-args.ts";
import {
  checkPermissionTable,
  planWritePresumedPasses,
  planWriteTablePasses,
  resolveForcedAsk,
  tableSkipsEnvelope,
  type PermissionVerdictInfo,
} from "./permissions/index.ts";

export type { CheckOptions, Mode, OutsideRootPolicy, PlanEnvelope, Verdict } from "./chain-types.ts";
export { allowedToolsIncludes } from "./plan-envelope-check.ts";
import type { CheckOptions, Verdict } from "./chain-types.ts";

const MAX_TOOL_NAME = 256;

export function getAlwaysAllow(db: Database, runId: string): boolean {
  return projectedAlwaysAllow(db, runId);
}

export function check(tool: string, args: unknown, opts: CheckOptions): Verdict {
  return withPathMemo(() => decide(tool, args, opts));
}

function decide(tool: string, args: unknown, opts: CheckOptions): Verdict {
  if (typeof tool !== "string" || tool.length === 0 || tool.length > MAX_TOOL_NAME) {
    return { verdict: "deny", reason: "malformed tool name" };
  }
  const def = getTool(opts.registry, tool);
  if (!def) {
    return { verdict: "deny", reason: `unknown tool: ${tool}` };
  }
  if (opts.mode === "plan" && def.mcp !== undefined) {
    return { verdict: "deny", reason: `${tool} is an external tool and cannot run in plan mode` };
  }

  const planDeny: Verdict = { verdict: "deny", reason: `${tool} is not read-tier (plan mode)` };
  const planWrite = opts.mode === "plan" && def.tier !== "read";
  const planCarve = planWrite ? planCarveRoot(opts.stateDir, opts.runId, args) : undefined;
  if (planWrite && !planCarve && !def.classify && !planWritePresumedPasses(opts, def)) return planDeny;

  let alwaysAllow = false;
  let allowAll = false;
  if (opts.db && opts.runId) {
    allowAll = runAllowAll(opts.db, opts.runId, opts.registry.version);
    // The old per-run flag only ever meant outside-root reads and writes; old paused runs must not gain the wider bypass.
    alwaysAllow = allowAll || projectedAlwaysAllow(opts.db, opts.runId);
  } else if (opts.alwaysAllow === true) {
    if (!opts.outsideRootPolicy) {
      return { verdict: "deny", reason: "always-allow requires kernel run state or explicit outsideRootPolicy" };
    }
    alwaysAllow = true;
    allowAll = true;
  }
  const autoAllow = opts.autoTier === true;

  const isReadFile = def.tier === "read" && tool === "read_file";
  const allowedSkillRoots = isReadFile ? opts.allowedSkillRoots : undefined;
  const allowedRoots = planCarve
    ? [planCarve]
    : allowedSkillRoots && allowedSkillRoots.length > 0
      ? [...(opts.outsideRootPolicy?.allowedRoots ?? []), ...allowedSkillRoots]
      : (opts.outsideRootPolicy?.allowedRoots ?? []);
  const stateDir = planCarve ? undefined : opts.stateDir;
  const allowOutsideReads = opts.outsideRootPolicy?.allowReads ?? false;
  const extraProjectRoots = planCarve ? undefined : opts.outsideRootPolicy?.projectRoots;
  const resolveOutside = opts.autoTier === true || ((def.tier === "read" || def.tier === "write" || def.tier === "spawn") && !planCarve);

  let resolvedAbs: string | undefined;
  const extraAbs: string[] = [];
  let inProjectRoot = true;
  let matchedRootReal: string | undefined;
  let autoRoot: string | undefined;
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
      ...(resolveOutside ? { autoTier: true as const } : {}),
      ...(opts.refusedSkillFile ? { refusedSkillFile: opts.refusedSkillFile } : {}),
      ...(allowedSkillRoots ? { allowedSkillRoots } : {}),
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
        classifyContext(opts.projectRoot, { stateDir, harnessRoot: opts.harnessRoot, allowedRoots, extraProjectRoots, autoTier: resolveOutside }, r.abs),
      );
      if ("denyReason" in out) return { verdict: "deny", reason: out.denyReason };
      baseClassification = out.classification;
      effectiveEffectClass = out.classification.effectClass;
    }
    resolvedAbs = r.abs;
    existed = Boolean(r.exists);
    const rMove = (r as { move?: { fromAbs?: unknown; toAbs?: unknown } }).move;
    for (const m of [rMove?.fromAbs, rMove?.toAbs]) {
      if (typeof m === "string" && m.length > 0) extraAbs.push(m);
    }
    if (r.effectiveEffectClass) {
      effectiveEffectClass = r.effectiveEffectClass;
    }
    if (r.reversibility === "irreversible") reversibility = "irreversible";
    const rExt = r as { inProjectRoot?: boolean; matchedRootReal?: string; autoRoot?: string };
    if (typeof rExt.inProjectRoot === "boolean") {
      inProjectRoot = rExt.inProjectRoot;
    } else {
      const rootReal = rootRealOf(opts.projectRoot);
      inProjectRoot = rootReal ? containedIn(rootReal, r.abs) : false;
    }
    matchedRootReal = rExt.matchedRootReal ?? rootRealOf(opts.projectRoot) ?? undefined;
    autoRoot = rExt.autoRoot;
  } else {
    const declaredPathsReason = (): string | null => {
      for (const key of def.paths ?? []) {
        const v = (args as Record<string, unknown> | null)?.[key];
        if (typeof v !== "string" || v.length === 0) return "path must be a non-empty string";
        const r = resolveInAllowedRoots(opts.projectRoot, allowedRoots, v, resolveOutside ? { autoTier: true } : undefined);
        if (r.status === "escape") return `path escapes project root: ${v}`;
        if (r.status === "missing" && def.tier === "read") return `path not found: ${v}`;
        if (r.status === "unreadable") return `path unreachable: ${v} (${r.detail})`;
        resolvedAbs = r.status === "ok" ? r.abs : r.candidateAbs;
        inProjectRoot = r.inProjectRoot;
        matchedRootReal = r.matchedRootReal;
        if (r.status === "ok" || r.status === "missing") autoRoot = r.autoRoot;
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
  if (!inProjectRoot && resolvedAbs !== undefined) {
    if (inExtraRoot(resolvedAbs, extraProjectRoots)) inProjectRoot = true;
  }
  if (autoRoot && def.tier !== "read" && isFilesystemRootReal(autoRoot)) {
    return { verdict: "deny", reason: `auto tier will not change entries directly in a drive root: ${resolvedAbs ?? autoRoot}` };
  }
  if (!def.resolve) {
    if (def.classify) {
      const out = runClassify(
        def,
        args,
        classifyContext(opts.projectRoot, { stateDir, harnessRoot: opts.harnessRoot, allowedRoots, extraProjectRoots, autoTier: resolveOutside }, resolvedAbs),
      );
      if ("denyReason" in out) return { verdict: "deny", reason: out.denyReason };
      baseClassification = out.classification;
      effectiveEffectClass = out.classification.effectClass;
    }
  }

  const planTableAllow =
    planWrite && !planCarve
      ? planWriteTablePasses(opts, def, {
          effectiveEffectClass,
          ...(baseClassification?.readOnly !== undefined ? { baseReadOnly: baseClassification.readOnly } : {}),
          ...(baseClassification?.outsideWrite !== undefined
            ? { baseOutsideWrite: baseClassification.outsideWrite }
            : {}),
          ...(baseClassification?.outsideUnclear ? { baseOutsideUnclear: true as const } : {}),
          ...(baseClassification?.outsideReadOnly ? { baseOutsideReadOnly: true as const } : {}),
          ...(baseClassification?.alsoEffects ? { baseAlsoEffects: baseClassification.alsoEffects } : {}),
          inProjectRoot,
          reversibility,
        })
      : false;
  if (planWrite && !(planCarve ? effectiveEffectClass === "file_write" : baseClassification?.readOnly === true) && !planTableAllow) {
    return planDeny;
  }

  let ruleTarget: RuleTarget = def.mcp !== undefined ? { mcpTool: true } : {};
  if (resolvedAbs) {
    if (isCriticalDeniedPath(resolvedAbs)) {
      return { verdict: "deny", reason: `critical OS/user path denied: ${resolvedAbs}` };
    }
    const projectReal = rootRealOf(opts.projectRoot);
    const harnessReal = opts.harnessRoot ? rootRealOf(opts.harnessRoot) : null;
    ruleTarget = {
      ...(inProjectRoot && projectReal ? { rel: relativeForward(resolvedAbs, projectReal) } : {}),
      harnessFile: harnessReal ? containedIn(harnessReal, resolvedAbs) : false,
      ...(def.mcp !== undefined ? { mcpTool: true } : {}),
    };
    if (isSecretPath(resolvedAbs, stateDir) && !(def.tier !== "read" && isPolicyWritePath(resolvedAbs, opts.projectRoot, undefined, opts.stateDir))) {
      return { verdict: "deny", reason: "secret path refused" };
    }
    if (def.tier === "read") {
      const refusedSkill = opts.refusedSkillFile?.(resolvedAbs);
      if (refusedSkill) return { verdict: "deny", reason: refusedSkill };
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
    const seenClassification = finalClassification(def, baseClassification, effectiveEffectClass, inProjectRoot);
    const seenHash = argHash(tool, args);
    if (deniedHash(opts.db, opts.runId, seenClassification.grantKey, seenHash)) {
      const denial = denialNote(opts.db, opts.runId, seenClassification.grantKey, seenHash);
      const reason = denialReason(denial);
      return { verdict: "deny", reason, classification: seenClassification };
    }
  }

  const approvalRule = matchApprovalRule(opts.approvalsAllow, tool, effectiveEffectClass, inProjectRoot, ruleTarget);
  let autoApprovedBy: string | undefined;

  const skillReadAllowed =
    isReadFile &&
    resolvedAbs !== undefined &&
    allowedSkillRoots !== undefined &&
    allowedSkillRoots.some((root) => containedIn(root, resolvedAbs!));
  const permGate = checkPermissionTable({
    tool,
    def,
    args,
    mode: opts.mode,
    autoTier: opts.autoTier === true, ...(opts.smart === true ? { smart: true as const } : {}),
    merged: opts.permissions,
    resolvedAbs,
    extraAbs,
    projectRoot: opts.projectRoot,
    ...(opts.stateDir !== undefined ? { stateDir: opts.stateDir } : {}),
    humanApprovalId: opts.humanApprovalId,
    inProjectRoot: inProjectRoot || skillReadAllowed,
    matchedRootReal,
    effectiveEffectClass,
    baseClassification,
    reversibility,
    autoRoot,
    ...(opts.db && opts.runId ? { untrustedArgs: () => argsRepeatResults(opts.db!, opts.runId!, args) } : {}),
    ...(def.mcp !== undefined ? { mcpTool: true as const } : {}),
  });
  if ("verdict" in permGate) return permGate.verdict;
  const permClassification = permGate.classification;
  let tableAllow = permGate.tableAllow;
  let forceAsk = permGate.forceAsk;
  if (tableAllow) autoApprovedBy = `permissions:${tableAllow.mode}.${tableAllow.category}`;

  const grantInput: GrantAllowInput = {
    tool,
    args,
    registry: opts.registry,
    db: opts.db, runId: opts.runId,
    projectGrants: opts.projectGrants,
    commandWritesOutside: baseClassification?.outsideWrite === true,
    abs: resolvedAbs,
    inProjectRoot,
    matchedRootReal,
    effectiveEffectClass,
    reversibility,
    ...(def.mcp !== undefined ? { mcpMark: def.mcp } : {}),
    ...(opts.mcpAllowed ? { mcpAllowed: opts.mcpAllowed } : {}),
  };

  const modeAskInput = {
    def,
    tool,
    grantInput,
    allowAll,
    autoAllow,
    alwaysAllow,
    allowOutsideReads: allowOutsideReads || skillReadAllowed,
    approvalRule,
    humanApprovalId: opts.humanApprovalId,
    inProjectRoot,
    planCarve,
    baseClassification,
    matchedRootReal,
    autoRoot,
  };
  const defers = opts.envelopeDefersToTable === true && permGate.tableDefaultAllow === true && !("verdict" in (runModeAsks({ ...modeAskInput, autoApprovedBy }) ?? {}));
  // Unapproved default build envelopes cap at read, so only defer when the envelope already admits MCP tools.
  const mcpDefers =
    opts.envelopeDefersToTable === true &&
    def.mcp !== undefined &&
    opts.planHumanApproved !== true &&
    opts.planEnvelope !== undefined &&
    allowedToolsIncludes(opts.planEnvelope.allowedTools, tool, true);
  if (opts.planEnvelope && !mcpDefers && !tableSkipsEnvelope(opts, tool, tableAllow !== undefined || defers, forceAsk !== undefined, def.mcp !== undefined)) {
    const decided = decidePlanEnvelope(
      {
        tool,
        ...(def.mcp !== undefined ? { mcpTool: true as const } : {}),
        planEnvelope: skillReadAllowed ? { ...opts.planEnvelope, allowOutsideRoot: true } : opts.planEnvelope,
        effectiveEffectClass,
        inProjectRoot,
        approvalRule,
        allowAll,
        autoAllow,
        humanApprovalId: opts.humanApprovalId,
        amendmentApproved: opts.amendmentApproved,
        abs: resolvedAbs,
        matchedRootReal,
        classification: finalClassification(def, baseClassification, effectiveEffectClass, inProjectRoot),
        reversibility,
      },
      ALLOW_ALL,
      AUTO_TIER,
    );
    if (decided.ask) return decided.ask;
    if (decided.autoApprovedBy !== undefined) autoApprovedBy = decided.autoApprovedBy;
  }

  if (forceAsk) {
    const forced = resolveForcedAsk({
      forceAsk,
      grantInput,
      classification: permClassification,
      tier: def.tier,
      allowAll,
      autoAllow,
      approvalRule,
      autoApprovedBy,
      humanApprovalId: opts.humanApprovalId,
      inProjectRoot,
      matchedRootReal,
      autoRoot,
    });
    if ("verdict" in forced) return forced.verdict;
    autoApprovedBy = forced.autoApprovedBy;
  }

  if (!tableAllow) {
    const asked = runModeAsks({ ...modeAskInput, autoApprovedBy });
    if (asked) {
      if ("verdict" in asked) return asked.verdict;
      autoApprovedBy = asked.autoApprovedBy;
    }
  }

  return {
    verdict: "allow",
    reason: def.tier === "read" ? "read-tier" : "build-tier",
    abs: resolvedAbs,
    inProjectRoot,
    matchedRootReal,
    effectiveEffectClass,
    classification: finalClassification(def, baseClassification, effectiveEffectClass, inProjectRoot),
    reversibility,
    ...(autoApprovedBy ? { autoApprovedBy } : {}),
    ...(tableAllow ? { permission: tableAllow } : {}),
    ...(planCarve ? { planCarve } : {}),
    ...(autoRoot ? { autoRoot } : {}),
  };
}
