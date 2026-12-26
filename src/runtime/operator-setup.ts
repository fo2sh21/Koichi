import { dirname, join, resolve } from "node:path";
import { USER_CONFIG_ENV } from "../core/app-name.ts";
import type { PricingConfig, ProviderConfig, QuotaConfig, ReviewerConfig, SkillsConfig } from "../config/operator.ts";
import type { GuidesConfig } from "../config/guides.ts";
import type { CodeGraphConfig, CodeModeConfig } from "../config/code-graph-config.ts";
import type { PartialPermTable } from "../gateway/permissions/config.ts";
import { loadOperatorConfig, trustProjectConfig } from "../config/trust.ts";
import { isFolderTrusted, trustFolder } from "../config/folder-trust.ts";
import { EFFECT_CLASS_RANK } from "../tools/contracts.ts";

export interface CliOperatorConfig {
  operatorInstructions?: string;
  toolsOutputBudget?: number;
  provider?: string;
  providers?: Readonly<Record<string, ProviderConfig>>;
  fallback?: readonly string[];
  approvalsAllow?: readonly string[];
  /** User-layer permissions table (project config files may not carry permissions); merged with the approved project policy by the caller. */
  permissions?: PartialPermTable;
  quota?: QuotaConfig;
  pricing?: PricingConfig;
  reviewer?: ReviewerConfig;
  skills?: SkillsConfig;
  guides?: GuidesConfig;
  userConfigPath?: string;
  codeGraph?: CodeGraphConfig;
  codeMode?: CodeModeConfig;
  softWindow?: number;
  warnings: string[];
}

export function cliUserConfigPath(stateDir: string): string {
  return process.env[USER_CONFIG_ENV] || join(dirname(resolve(stateDir)), "config.json");
}

export function loadCliOperatorConfig(stateDir: string, projectRoot: string, knownTools: ReadonlySet<string>): CliOperatorConfig {
  const userPath = cliUserConfigPath(stateDir);
  const loaded = loadOperatorConfig({ stateDir, projectRoot, userPath });
  const warnings = [...loaded.warnings];
  if (loaded.untrustedProject) {
    const paths = loaded.untrustedProject.files.map((f) => f.path).join(", ");
    warnings.push(`project config not trusted, skipped: ${paths}. Run "cli.ts trust" in this project to use it.`);
  }
  const allow = loaded.config.approvals?.allow;
  let approvalsAllow: readonly string[] | undefined;
  if (allow && allow.length > 0) {
    const kept: string[] = [];
    for (const entry of allow) {
      if (entry === "self_config" || entry === "persistent_effect") {
        warnings.push(`approvals.allow: "${entry}" can never be auto-approved, ignored`);
      } else if (!knownTools.has(entry) && !Object.hasOwn(EFFECT_CLASS_RANK, entry)) {
        warnings.push(`approvals.allow: unknown tool or effect class "${entry}", ignored`);
      } else {
        kept.push(entry);
      }
    }
    if (kept.length > 0) approvalsAllow = kept;
  }
  return {
    ...(loaded.config.instructions ? { operatorInstructions: loaded.config.instructions } : {}),
    ...(loaded.config.tools?.outputBudget !== undefined ? { toolsOutputBudget: loaded.config.tools.outputBudget } : {}),
    ...(loaded.config.provider !== undefined ? { provider: loaded.config.provider } : {}),
    ...(loaded.config.providers ? { providers: loaded.config.providers } : {}),
    ...(loaded.config.fallback ? { fallback: loaded.config.fallback } : {}),
    ...(approvalsAllow ? { approvalsAllow } : {}),
    ...(loaded.config.permissions ? { permissions: loaded.config.permissions } : {}),
    ...(loaded.config.quota ? { quota: loaded.config.quota } : {}),
    ...(loaded.config.pricing ? { pricing: loaded.config.pricing } : {}),
    ...(loaded.config.reviewer ? { reviewer: loaded.config.reviewer } : {}),
    ...(loaded.config.skills ? { skills: loaded.config.skills } : {}),
    ...(loaded.config.guides ? { guides: loaded.config.guides, userConfigPath: userPath } : {}),
    ...(loaded.config.codeGraph ? { codeGraph: loaded.config.codeGraph } : {}),
    ...(loaded.config.codeMode ? { codeMode: loaded.config.codeMode } : {}),
    ...(loaded.config.context?.softWindow !== undefined ? { softWindow: loaded.config.context.softWindow } : {}),
    warnings,
  };
}

export function trustCliProject(stateDir: string, projectRoot: string): { trusted: string[]; alreadyTrusted: boolean } {
  const loaded = loadOperatorConfig({ stateDir, projectRoot, userPath: cliUserConfigPath(stateDir) });
  if (loaded.projectConfigErrors && loaded.projectConfigErrors.length > 0) {
    throw new Error(loaded.projectConfigErrors.join("; "));
  }
  if (loaded.untrustedProject) {
    trustFolder(stateDir, projectRoot);
    trustProjectConfig(stateDir, projectRoot, loaded.untrustedProject.sha256);
    return { trusted: loaded.untrustedProject.files.map((f) => f.path), alreadyTrusted: false };
  }
  if (!isFolderTrusted(stateDir, projectRoot)) {
    trustFolder(stateDir, projectRoot);
    return { trusted: [], alreadyTrusted: false };
  }
  return { trusted: [], alreadyTrusted: true };
}
