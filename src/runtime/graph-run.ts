import { allowedToolsIncludes } from "../gateway/plan-envelope-check.ts";
import { loadAttachment } from "../context/attachments.ts";
import { loadProjectPolicy } from "../gateway/policy.ts";
import { effectivePermissions } from "../gateway/permissions/effective.ts";
import type { OutsideRootPolicy, PlanEnvelope } from "../gateway/gateway.ts";
import type { Mode } from "../protocol/common.ts";
import type { Provider } from "../providers/types.ts";
import { effectiveCodeGraph } from "../config/code-graph-config.ts";
import { catalogExecOpts } from "../tools/code-graph-registry.ts";
import type { ToolCatalog } from "../tools/catalog.ts";
import { EFFECT_CLASS_RANK } from "../tools/contracts.ts";
import type { GraphManifestSpec } from "../graph/nodes.ts";
import type { GraphExecutorOptions, RunAttachment } from "../graph/engine/types.ts";
import { resolveCliLiveOptions } from "./cli-live.ts";
import { openSkillSet } from "./skills-home.ts";
import { loadUserGuides, openGuideSet } from "./guides-home.ts";
import { openMcpSetForProject, reportMcpWarnings } from "./mcp-home.ts";
import { openEngineHooksForProject } from "./hooks-home.ts";
import { openEngineLspForProject } from "./lsp-home.ts";
import { sanitizeCliText } from "./cli-sanitize.ts";
import type { OutsideApprovals } from "../outside/approvals.ts";
import type { OutsideLauncher } from "../outside/launch.ts";

export interface GraphRunSetupInput {
  catalog: ToolCatalog;
  mode: Mode;
  projectRoot: string;
  stateDir: string;
  harnessRoot?: string;
  outsideRootPolicy?: OutsideRootPolicy;
  outsideApprovals?: OutsideApprovals;
  outsideLauncher?: OutsideLauncher;
  providerFactory?: () => Provider;
  flagProviders?: string[];
  alwaysAllow?: boolean;
  approvePlan?: boolean;
  maxSteps?: number;
  maxTokens?: number;
  maxCostUsd?: number;
  notifyOnly?: boolean;
  attachPaths?: string[];
}

export type GraphRunSetupResult =
  | { ok: true; execOpts: GraphExecutorOptions; policyIgnored?: string }
  | { ok: false; exitCode: number; output: string };

export function applyClientEnvelope(
  manifest: GraphManifestSpec,
  clientEnvelope: PlanEnvelope,
  baseline: PlanEnvelope,
  isMcpTool: (tool: string) => boolean = () => false,
): GraphManifestSpec {
  const allowedTools = clientEnvelope.allowedTools.filter((t) => allowedToolsIncludes(baseline.allowedTools, t, isMcpTool(t)));
  const clientRank = EFFECT_CLASS_RANK[clientEnvelope.maxEffectClass];
  const baseRank = EFFECT_CLASS_RANK[baseline.maxEffectClass];
  const maxEffectClass = clientRank <= baseRank ? clientEnvelope.maxEffectClass : baseline.maxEffectClass;
  const allowOutsideRoot = clientEnvelope.allowOutsideRoot === true && baseline.allowOutsideRoot === true;
  return {
    ...manifest,
    planEnvelope: { allowedTools, maxEffectClass, allowOutsideRoot },
  };
}

export function resolveGraphRunSetup(input: GraphRunSetupInput): GraphRunSetupResult {
  const loaded: RunAttachment[] = [];
  for (const attachPath of input.attachPaths ?? []) {
    const res = loadAttachment(attachPath, {
      projectRoot: input.projectRoot,
      allowedRoots: input.outsideRootPolicy?.allowedRoots,
      stateDir: input.stateDir,
      ...(input.harnessRoot !== undefined ? { harnessRoot: input.harnessRoot } : {}),
    });
    if (!res.ok) return { ok: false, exitCode: 2, output: res.reason };
    loaded.push({ part: res.part, content: res.content });
  }

  const execMode = input.mode === "plan" ? "plan" : "build";
  const smart = input.mode === "smart" ? true : undefined;
  const attended = false;
  let execOpts: GraphExecutorOptions;
  let policyIgnored: string | undefined;
  let policyRegistryVersion: string;
  let userRules: Parameters<typeof effectivePermissions>[0];
  let reviewer: GraphExecutorOptions["reviewer"];
  const warnMcp = (msg: string): void => {
    console.error(sanitizeCliText(msg));
  };
  if (input.providerFactory) {
    const skills = openSkillSet({
      stateDir: input.stateDir,
      projectRoot: input.projectRoot,
      attended,
      toolNames: new Set(input.catalog.base.tools.keys()),
    });
    const skillReg = input.catalog.withSkill(input.catalog.base, skills.hasSkillTool());
    if (skillReg !== input.catalog.base) skills.setToolNames(new Set(skillReg.tools.keys()));
    const userGuides = loadUserGuides(input.stateDir);
    const guides = userGuides
      ? openGuideSet({
          stateDir: input.stateDir,
          guides: userGuides.guides,
          definedIn: userGuides.definedIn,
          ...(input.outsideApprovals ? { approvals: input.outsideApprovals } : {}),
          ...(input.outsideLauncher ? { launcher: input.outsideLauncher } : {}),
        })
      : undefined;
    const guideReg = input.catalog.withGuide(skillReg, Boolean(guides?.hasGuideTool()));
    policyRegistryVersion = guideReg.version;
    const mcp = openMcpSetForProject({
      stateDir: input.stateDir,
      projectRoot: input.projectRoot,
      ...(input.outsideApprovals ? { approvals: input.outsideApprovals } : {}),
      onWarning: warnMcp,
    });
    const registry = input.catalog.withMcp(guideReg, mcp);
    reportMcpWarnings(mcp, warnMcp);
    const hooks = openEngineHooksForProject({
      stateDir: input.stateDir,
      projectRoot: input.projectRoot,
      ...(input.outsideApprovals ? { approvals: input.outsideApprovals } : {}),
      ...(input.outsideLauncher ? { launcher: input.outsideLauncher } : {}),
      onWarning: warnMcp,
    });
    const lsp = openEngineLspForProject({
      stateDir: input.stateDir,
      projectRoot: input.projectRoot,
      onWarning: warnMcp,
    });
    execOpts = {
      mode: execMode,
      ...(smart === true ? { smart: true as const } : {}),
      projectRoot: input.projectRoot,
      stateDir: input.stateDir,
      provider: input.providerFactory(),
      registry,
      skills,
      ...(guides ? { guides } : {}),
      ...(mcp ? { mcp } : {}),
      ...(hooks ? { hooks } : {}),
      ...(lsp ? { lsp } : {}),
      attended,
    };
  } else {
    const live = resolveCliLiveOptions(input.catalog, input.flagProviders ?? [], input.stateDir, input.projectRoot);
    if (!live.ok) return { ok: false, exitCode: live.exitCode, output: live.output };
    userRules = live.op;
    reviewer = live.op.reviewer;
    const cgOpts = catalogExecOpts(input.catalog, effectiveCodeGraph(live.op.codeGraph, live.op.codeMode));
    const skills = openSkillSet({
      stateDir: input.stateDir,
      projectRoot: input.projectRoot,
      attended,
      toolNames: new Set(cgOpts.registry.tools.keys()),
    });
    const skillReg = input.catalog.withSkill(cgOpts.registry, skills.hasSkillTool());
    if (skillReg !== cgOpts.registry) skills.setToolNames(new Set(skillReg.tools.keys()));
    const guides = live.op.guides && Object.keys(live.op.guides).length > 0
      ? openGuideSet({
          stateDir: input.stateDir,
          guides: live.op.guides,
          definedIn: live.op.userConfigPath ?? "",
          ...(input.outsideApprovals ? { approvals: input.outsideApprovals } : {}),
          ...(input.outsideLauncher ? { launcher: input.outsideLauncher } : {}),
        })
      : undefined;
    const guideReg = input.catalog.withGuide(skillReg, Boolean(guides?.hasGuideTool()));
    policyRegistryVersion = guideReg.version;
    const mcp = openMcpSetForProject({
      stateDir: input.stateDir,
      projectRoot: input.projectRoot,
      ...(input.outsideApprovals ? { approvals: input.outsideApprovals } : {}),
      onWarning: warnMcp,
    });
    const registry = input.catalog.withMcp(guideReg, mcp);
    reportMcpWarnings(mcp, warnMcp);
    const hooks = openEngineHooksForProject({
      stateDir: input.stateDir,
      projectRoot: input.projectRoot,
      ...(input.outsideApprovals ? { approvals: input.outsideApprovals } : {}),
      ...(input.outsideLauncher ? { launcher: input.outsideLauncher } : {}),
      onWarning: warnMcp,
    });
    const lsp = openEngineLspForProject({
      stateDir: input.stateDir,
      projectRoot: input.projectRoot,
      ...(cgOpts.codeGraph ? { codeGraph: cgOpts.codeGraph } : {}),
      onWarning: warnMcp,
    });
    execOpts = {
      mode: execMode,
      ...(smart === true ? { smart: true as const } : {}),
      projectRoot: input.projectRoot,
      stateDir: input.stateDir,
      ...live.modelOpts,
      ...(live.quota ? { quota: live.quota } : {}),
      ...(live.op.operatorInstructions ? { operatorInstructions: live.op.operatorInstructions } : {}),
      ...(live.op.toolsOutputBudget !== undefined ? { toolsOutputBudget: live.op.toolsOutputBudget } : {}),
      ...(live.op.approvalsAllow ? { approvalsAllow: live.op.approvalsAllow } : {}),
      ...(live.op.skills ? { skillChecks: live.op.skills } : {}),
      ...(reviewer ? { reviewer } : {}),
      ...cgOpts,
      registry,
      skills,
      ...(guides ? { guides } : {}),
      ...(mcp ? { mcp } : {}),
      ...(hooks ? { hooks } : {}),
      ...(lsp ? { lsp } : {}),
      attended,
    };
  }

  const policy = loadProjectPolicy(input.stateDir, input.projectRoot, policyRegistryVersion);
  execOpts = {
    ...execOpts,
    permissions: effectivePermissions(userRules, policy.status === "approved" ? policy.permissions : undefined),
  };
  if (policy.status === "approved") {
    execOpts = { ...execOpts, projectGrants: { sha256: policy.sha256, grants: policy.grants } };
  } else if (policy.status === "ignored") {
    policyIgnored = policy.reason;
  }

  execOpts = {
    ...execOpts,
    ...(input.outsideRootPolicy ? { outsideRootPolicy: input.outsideRootPolicy } : {}),
    ...(input.harnessRoot !== undefined ? { harnessRoot: input.harnessRoot } : {}),
    ...(input.alwaysAllow !== undefined ? { alwaysAllow: input.alwaysAllow } : {}),
    ...(input.approvePlan !== undefined ? { approvePlan: input.approvePlan } : {}),
    ...(input.maxSteps !== undefined ? { maxSteps: input.maxSteps } : {}),
    ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
    ...(input.maxCostUsd !== undefined ? { maxCostUsd: input.maxCostUsd } : {}),
    ...(input.notifyOnly !== undefined ? { notifyOnly: input.notifyOnly } : {}),
    ...(loaded.length > 0 ? { attachments: loaded } : {}),
  };
  return policyIgnored !== undefined ? { ok: true, execOpts, policyIgnored } : { ok: true, execOpts };
}
