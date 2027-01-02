import { isAbsolute, resolve } from "node:path";
import { parseCommand } from "../../tools/run_cmd/parse.ts";
import { exeBaseOf } from "../../tools/run_cmd/table.ts";
import { stageWriteTargets } from "../../tools/run_cmd/stage-write-targets.ts";
import { effectClassOf, isPolicyWritePath, type Classification, type EffectClass, type Reversibility, type ToolDef, type ToolTier } from "../../tools/contracts.ts";
import type { AskScope, Mode, Verdict } from "../chain-types.ts";
import { grantAllowVerdict, grantSourceFor, mcpOneToolAllow, type GrantAllowInput } from "../grant-verdict.ts";
import { allowedToolsIncludes } from "../plan-envelope-check.ts";
import { ALLOW_ALL, AUTO_TIER } from "../mode-asks.ts";
import { finalClassification } from "../classify.ts";
import { categoriesFor, type CallFacts, type PermCategory } from "./categories.ts";
import type { MergedPermissions, PermSource } from "./config.ts";
import { decide, type PermMode, type PermTable, type PermValue } from "./decide.ts";
import { commandTextNamesPolicy } from "./policy-text.ts";
import { guardedTable } from "./effective.ts";
import { DEFAULT_TABLE } from "./table.ts";

export interface PermissionVerdictInfo {
  mode: PermMode;
  category: PermCategory;
  value: "allow" | "ask" | "deny" | "review";
  source: PermSource;
}

export type PermissionOverride =
  | { kind: "default" }
  | { kind: "deny"; reason: string; permission: PermissionVerdictInfo }
  | { kind: "ask"; reason: string; askScope: AskScope; permission: PermissionVerdictInfo }
  | { kind: "allow"; autoApprovedBy: string; permission: PermissionVerdictInfo };

export function effectivePermMode(mode: Mode, autoTier: boolean, smart?: boolean): PermMode {
  if (autoTier) return "auto";
  if (smart === true) return "smart";
  return mode;
}

export function overrideReason(mode: PermMode, permission: PermissionVerdictInfo): string {
  return `permissions: ${mode}.${permission.category} is ${permission.value} (${permission.source})`;
}

const SMART_CATEGORIES: readonly PermCategory[] = [
  "readProject",
  "writeProject",
  "irreversible",
  "readOutside",
  "writeOutside",
  "cmdReadOnly",
  "cmd",
  "cmdRisky",
  "network",
  "publish",
  "system",
  "harnessConfig",
];

let cachedSmartMerged: MergedPermissions | undefined;
function defaultSmartMerged(): MergedPermissions {
  if (!cachedSmartMerged) {
    const source = {} as Record<PermMode, Record<PermCategory, PermSource>>;
    for (const mode of ["plan", "build", "smart", "auto"] as const) {
      source[mode] = {} as Record<PermCategory, PermSource>;
      for (const category of SMART_CATEGORIES) source[mode][category] = "default";
    }
    cachedSmartMerged = { table: DEFAULT_TABLE, source };
  }
  return cachedSmartMerged;
}

// A plain web read is free in smart unless the person set the network cell; whatever else the call does still counts.
function askedCategories(mode: PermMode, facts: CallFacts, merged: MergedPermissions | undefined): PermCategory[] {
  const cats = categoriesFor(facts);
  if (mode !== "smart" || facts.webRead !== true) return cats;
  if (merged !== undefined && merged.source.smart.network !== "default") return cats;
  return cats.filter((category) => category !== "network");
}

// A toolset only adds tools whose own calls are still checked one by one.
function smartToolsetAllow(tool: string, args: unknown, mode: PermMode, merged: MergedPermissions | undefined): PermissionVerdictInfo | null {
  if (mode !== "smart" || tool !== "request_toolset") return null;
  if (merged !== undefined && merged.source.smart.harnessConfig !== "default") return null;
  return { mode, category: "harnessConfig", value: "allow", source: "default" };
}

function tableWithoutMcpAllow(mode: PermMode, table: PermTable): PermTable {
  if (mode === "auto") return table;
  const floor: PermValue = mode === "plan" ? "deny" : mode === "smart" ? "review" : "ask";
  const row = { ...table[mode] };
  for (const key of Object.keys(row) as PermCategory[]) {
    if (row[key] === "allow") row[key] = floor;
  }
  return { ...table, [mode]: row };
}

export function decidePermissionOverride(input: {
  tool: string;
  mode: PermMode;
  merged: MergedPermissions | undefined;
  facts: CallFacts;
  mcpTool?: boolean;
}): PermissionOverride {
  const merged = input.merged ?? (input.mode === "smart" ? defaultSmartMerged() : undefined);
  if (!merged) return { kind: "default" };
  const cats = askedCategories(input.mode, input.facts, merged);
  if (cats.length === 0) return { kind: "default" };
  const rawTable = guardedTable(input.mode, merged, input.facts);
  const mcpSmartTable =
    input.mcpTool === true && input.mode === "smart" && merged.source.smart.publish === "default"
      ? { ...rawTable, smart: { ...rawTable.smart, publish: "review" as const } }
      : rawTable;
  const clamped = input.mcpTool === true && input.mode !== "auto";
  const eff = decide(input.mode, cats, clamped ? tableWithoutMcpAllow(input.mode, mcpSmartTable) : mcpSmartTable);
  const defTableMode: PermMode = input.mode === "smart" ? "build" : input.mode;
  const def = decide(defTableMode, cats, DEFAULT_TABLE);
  if (eff.value === def.value) return { kind: "default" };
  const wasClamped = clamped && rawTable[input.mode][eff.category] === "allow";
  const permission: PermissionVerdictInfo = {
    mode: input.mode,
    category: eff.category,
    value: eff.value,
    source: wasClamped ? "default" : merged.source[input.mode][eff.category],
  };
  const reason = overrideReason(input.mode, permission);
  if (eff.value === "deny") return { kind: "deny", reason, permission };
  if (eff.value === "allow") {
    return { kind: "allow", autoApprovedBy: `permissions:${input.mode}.${eff.category}`, permission };
  }
  return { kind: "ask", reason, askScope: askScopeFor(eff.category), permission };
}

function askScopeFor(category: PermCategory): AskScope {
  if (category === "readOutside" || category === "writeOutside") return "outside_root";
  if (category === "irreversible") return "irreversible";
  return "always_ask_class";
}

export function isPolicyFilePath(abs: string, projectRoot: string, memo?: Map<string, string>, stateDir?: string): boolean {
  return isPolicyWritePath(abs, projectRoot, memo, stateDir);
}

function runCmdWritesPolicyFile(args: unknown, cwdAbs: string, projectRoot: string, stateDir?: string): boolean {
  if (typeof args !== "object" || args === null) return false;
  const command = (args as { command?: unknown }).command;
  if (typeof command !== "string" || command.length === 0) return false;
  const parsed = parseCommand(command);
  if (commandTextNamesPolicy(command, parsed.ok ? parsed.chain : undefined)) return true;
  if (!parsed.ok) return false;
  const canonicalMemo = new Map<string, string>();
  for (const stage of parsed.chain.stages) {
    if (stage.argv.length === 0) continue;
    const exe = exeBaseOf(stage.argv[0] ?? "");
    for (const target of stageWriteTargets(exe, stage.argv)) {
      if (target.length === 0) continue;
      const abs = isAbsolute(target) ? resolve(target) : resolve(cwdAbs, target);
      if (isPolicyFilePath(abs, projectRoot, canonicalMemo, stateDir)) return true;
    }
  }
  return false;
}

export function isPolicyWrite(input: {
  tool: string;
  def: ToolDef;
  args: unknown;
  resolvedAbs: string | undefined;
  extraAbs?: readonly string[];
  projectRoot: string;
  stateDir?: string;
}): boolean {
  if (input.tool === "run_cmd" && typeof input.resolvedAbs === "string") {
    return runCmdWritesPolicyFile(input.args, input.resolvedAbs, input.projectRoot, input.stateDir);
  }
  if (input.def.tier === "read") return false;
  const cands = [input.resolvedAbs, ...(input.extraAbs ?? [])];
  return cands.some((a) => typeof a === "string" && isPolicyFilePath(a, input.projectRoot, undefined, input.stateDir));
}

export type PermissionGate =
  | { verdict: Verdict }
  | { pass: true; tableAllow?: PermissionVerdictInfo; forceAsk?: ForcedAsk; tableDefaultAllow?: true; classification: Classification };

export function checkPermissionTable(input: {
  tool: string;
  def: ToolDef;
  args: unknown;
  mode: Mode;
  autoTier: boolean;
  smart?: boolean;
  merged: MergedPermissions | undefined;
  resolvedAbs: string | undefined;
  extraAbs?: readonly string[];
  projectRoot: string;
  stateDir?: string;
  humanApprovalId: string | undefined;
  inProjectRoot: boolean;
  matchedRootReal: string | undefined;
  effectiveEffectClass: EffectClass;
  baseClassification: Classification | undefined;
  reversibility: Reversibility;
  autoRoot: string | undefined;
  untrustedArgs?: () => boolean;
  mcpTool?: boolean;
}): PermissionGate {
  const classification = finalClassification(input.def, input.baseClassification, input.effectiveEffectClass, input.inProjectRoot);
  const policyAsk = checkPolicyFileAsk({
    tool: input.tool,
    def: input.def,
    args: input.args,
    resolvedAbs: input.resolvedAbs,
    ...(input.extraAbs ? { extraAbs: input.extraAbs } : {}),
    projectRoot: input.projectRoot,
    ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {}),
    humanApprovalId: input.humanApprovalId,
    inProjectRoot: input.inProjectRoot,
    matchedRootReal: input.matchedRootReal,
    effectiveEffectClass: input.effectiveEffectClass,
    classification,
    reversibility: input.reversibility,
    autoRoot: input.autoRoot,
  });
  if (policyAsk) return { verdict: policyAsk };
  const permMode = effectivePermMode(input.mode, input.autoTier, input.smart);
  const facts: CallFacts = {
    tier: input.def.tier,
    effectClass: input.effectiveEffectClass,
    readOnly: classification.readOnly,
    inProjectRoot: input.inProjectRoot,
    outsideWrite: classification.outsideWrite,
    ...(classification.outsideUnclear ? { outsideUnclear: true as const } : {}),
    ...(classification.outsideReadOnly ? { outsideReadOnly: true as const } : {}),
    ...(input.effectiveEffectClass === "network_call" && input.baseClassification?.readOnly === true ? { webRead: true as const } : {}),
    ...(classification.alsoEffects ? { alsoEffects: classification.alsoEffects } : {}),
    reversibility: input.reversibility,
    ...(input.untrustedArgs ? { untrustedArgs: input.untrustedArgs } : {}),
  };
  const toolset = smartToolsetAllow(input.tool, input.args, permMode, input.merged);
  if (toolset) return { pass: true, tableAllow: toolset, classification };
  const permOverride = decidePermissionOverride({ tool: input.tool, mode: permMode, merged: input.merged, facts, ...(input.mcpTool ? { mcpTool: true as const } : {}) });
  if (permOverride.kind === "deny") {
    return {
      verdict: { verdict: "deny", reason: permOverride.reason, classification, permission: permOverride.permission },
    };
  }
  if (permOverride.kind === "allow") {
    return { pass: true, tableAllow: permOverride.permission, classification };
  }
  if (permOverride.kind === "ask") {
    return {
      pass: true,
      forceAsk: { reason: permOverride.reason, askScope: permOverride.askScope, permission: permOverride.permission },
      classification,
    };
  }
  if (defaultTableAllows(permMode, input.merged, facts, input.mcpTool)) return { pass: true, tableDefaultAllow: true, classification };
  return { pass: true, classification };
}

function defaultTableAllows(mode: PermMode, merged: MergedPermissions | undefined, facts: CallFacts, mcpTool?: boolean): boolean {
  if (mcpTool === true && mode !== "auto") return false;
  const cats = askedCategories(mode, facts, merged);
  if (cats.length === 0) return facts.webRead === true;
  return decide(mode, cats, merged?.table ?? DEFAULT_TABLE).value === "allow";
}

export function planWriteTablePasses(
  opts: { mode: Mode; autoTier?: boolean; smart?: boolean; permissions?: MergedPermissions },
  def: ToolDef,
  facts: { effectiveEffectClass: EffectClass; baseReadOnly?: boolean; baseOutsideWrite?: boolean; baseOutsideUnclear?: true; baseOutsideReadOnly?: true; baseAlsoEffects?: readonly EffectClass[]; inProjectRoot: boolean; reversibility: Reversibility },
): boolean {
  if (!opts.permissions) return false;
  const outcome = decidePermissionOverride({
    tool: def.name,
    mode: effectivePermMode(opts.mode, opts.autoTier === true, opts.smart),
    merged: opts.permissions,
    facts: {
      tier: def.tier,
      effectClass: facts.effectiveEffectClass,
      readOnly: facts.baseReadOnly ?? facts.effectiveEffectClass === "read",
      inProjectRoot: facts.inProjectRoot,
      outsideWrite: facts.baseOutsideWrite ?? false,
      ...(facts.baseOutsideUnclear ? { outsideUnclear: true as const } : {}),
      ...(facts.baseOutsideReadOnly ? { outsideReadOnly: true as const } : {}),
      ...(facts.baseAlsoEffects ? { alsoEffects: facts.baseAlsoEffects } : {}),
      reversibility: facts.reversibility,
    },
  });
  return outcome.kind === "allow" || outcome.kind === "ask";
}

export function planWritePresumedPasses(
  opts: { mode: Mode; autoTier?: boolean; smart?: boolean; permissions?: MergedPermissions },
  def: ToolDef,
): boolean {
  if (!opts.permissions) return false;
  const effectClass = effectClassOf(def);
  const outcome = decidePermissionOverride({
    tool: def.name,
    mode: effectivePermMode(opts.mode, opts.autoTier === true, opts.smart),
    merged: opts.permissions,
    facts: {
      tier: def.tier,
      effectClass,
      readOnly: effectClass === "read",
      inProjectRoot: true,
      outsideWrite: false,
      reversibility: def.reversibility ?? "reversible",
    },
  });
  return outcome.kind === "allow" || outcome.kind === "ask";
}

export function checkPolicyFileAsk(input: {
  tool: string;
  def: ToolDef;
  args: unknown;
  resolvedAbs: string | undefined;
  extraAbs?: readonly string[];
  projectRoot: string;
  stateDir?: string;
  humanApprovalId: string | undefined;
  inProjectRoot: boolean;
  matchedRootReal: string | undefined;
  effectiveEffectClass: EffectClass;
  classification: Classification;
  reversibility: Reversibility;
  autoRoot: string | undefined;
}): Verdict | null {
  if (
    !isPolicyWrite({
      tool: input.tool,
      def: input.def,
      args: input.args,
      resolvedAbs: input.resolvedAbs,
      ...(input.extraAbs ? { extraAbs: input.extraAbs } : {}),
      projectRoot: input.projectRoot,
      ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {}),
    })
  ) {
    return null;
  }
  if (input.humanApprovalId) return null;
  return {
    verdict: "ask",
    reason: `write to policy file requires explicit human approval: ${input.resolvedAbs ?? input.tool}`,
    abs: input.resolvedAbs,
    inProjectRoot: input.inProjectRoot,
    matchedRootReal: input.matchedRootReal,
    effectiveEffectClass: input.effectiveEffectClass,
    classification: input.classification,
    reversibility: input.reversibility,
    askScope: "policy_file",
    ...(input.autoRoot ? { autoRoot: input.autoRoot } : {}),
  };
}

export type ForcedAsk = { reason: string; askScope: AskScope; permission: PermissionVerdictInfo };

export function resolveForcedAsk(input: {
  forceAsk: ForcedAsk;
  grantInput: GrantAllowInput;
  classification: Classification;
  tier: ToolTier;
  allowAll: boolean;
  autoAllow: boolean;
  approvalRule: string | null;
  autoApprovedBy: string | undefined;
  humanApprovalId: string | undefined;
  inProjectRoot: boolean;
  matchedRootReal: string | undefined;
  autoRoot: string | undefined;
}): { verdict: Verdict } | { pass: true; autoApprovedBy: string | undefined } {
  const forced = input.forceAsk;
  if (!input.humanApprovalId) {
    if (input.grantInput.mcpMark !== undefined) {
      const allowed = mcpOneToolAllow(
        input.grantInput,
        input.autoApprovedBy,
        input.classification,
        input.tier === "read" ? "read-tier" : "build-tier",
        forced.permission,
      );
      if (allowed) return { verdict: allowed };
    } else {
      const source = grantSourceFor(input.grantInput, input.classification);
      if (source) {
        return {
          verdict: {
            ...grantAllowVerdict(
              input.grantInput,
              input.autoApprovedBy,
              source,
              input.classification,
              input.tier === "read" ? "read-tier" : "build-tier",
            ),
            permission: forced.permission,
          },
        };
      }
    }
    if (input.allowAll || input.autoAllow) {
      return { pass: true, autoApprovedBy: input.allowAll ? ALLOW_ALL : AUTO_TIER };
    }
    if (input.approvalRule !== null) {
      return { pass: true, autoApprovedBy: input.approvalRule };
    }
    return {
      verdict: {
        verdict: "ask",
        reason: forced.reason,
        abs: input.grantInput.abs,
        inProjectRoot: input.inProjectRoot,
        matchedRootReal: input.matchedRootReal,
        effectiveEffectClass: input.grantInput.effectiveEffectClass,
        classification: input.classification,
        reversibility: input.grantInput.reversibility,
        askScope: forced.askScope,
        permission: forced.permission,
        ...(input.autoRoot ? { autoRoot: input.autoRoot } : {}),
      },
    };
  }
  return { pass: true, autoApprovedBy: input.autoApprovedBy };
}

export function tableSkipsEnvelope(
  opts: { planEnvelope?: { allowedTools: readonly string[] }; planHumanApproved?: boolean },
  tool: string,
  tableAllow: boolean,
  tableAsk: boolean,
  mcpTool?: boolean,
): boolean {
  if (!tableAllow && !tableAsk) return false;
  if (opts.planHumanApproved !== true) return true;
  return tableAllow && !allowedToolsIncludes(opts.planEnvelope?.allowedTools ?? [], tool, mcpTool === true);
}
