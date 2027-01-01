import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { APP_DIR, USER_CONFIG_ENV } from "../core/app-name.ts";
import { registerLoadedSecret } from "../core/scrub.ts";
import { containsSecretValue } from "../core/state-dir.ts";
import { parseJsonc } from "./jsonc.ts";
import { assertHttpsOrLoopback } from "./update-url.ts";
import { parsePricingConfig, mergePricingConfig, UNSAFE_KEYS, type PricingConfig, type PricingModelConfig } from "./pricing-config.ts";
import { parseCodeGraph, parseCodeMode, mergeCodeGraph, type CodeGraphConfig, type CodeModeConfig } from "./code-graph-config.ts";
import { MIN_SOFT_WINDOW } from "../context/governor.ts";
import { parseContextConfig, parsePositiveWindow, type ContextConfig } from "./context-config.ts";
import { mergeGuidesConfig, parseGuidesConfig, type GuidesConfig } from "./guides.ts";
import { parsePermissions, type PartialPermTable } from "../gateway/permissions/config.ts";
import { resolveReviewerConfig } from "../gateway/review/index.ts";
import type { ReviewerConfig } from "../gateway/review/index.ts";
export type { ReviewerConfig };
import type { PermCategory } from "../gateway/permissions/categories.ts";
import type { PermMode, PermValue } from "../gateway/permissions/decide.ts";

export type { PricingConfig, PricingModelConfig };

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export interface ProviderConfig {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  dialect?: string;
  imageInput?: boolean;
  effort?: EffortLevel;
  maxOutputTokens?: number;
  effectiveWindow?: number;
  softWindow?: number;
}

export interface QuotaSourceConfig {
  enabled?: boolean;
  token?: string;
}

export interface QuotaConfig {
  stopAtPercent?: number;
  minBalance?: number;
  everyTurns?: number;
  enabled?: boolean;
  sources?: Record<string, QuotaSourceConfig>;
}

export interface ToolsConfig {
  outputBudget?: number;
}

export interface UpdateConfig {
  manifestUrl?: string;
}

export interface SkillsConfig {
  checkModel?: string;
  checkFallbackModel?: string;
  hint?: boolean;
}

export function resolveSkillsConfig(raw: unknown): SkillsConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("skills must be an object");
  }
  const rec = raw as Record<string, unknown>;
  const out: SkillsConfig = {};
  if (rec.checkModel !== undefined) {
    if (typeof rec.checkModel !== "string" || rec.checkModel.length === 0) {
      throw new Error("skills.checkModel must be a non-empty string");
    }
    out.checkModel = rec.checkModel;
  }
  if (rec.checkFallbackModel !== undefined) {
    if (typeof rec.checkFallbackModel !== "string" || rec.checkFallbackModel.length === 0) {
      throw new Error("skills.checkFallbackModel must be a non-empty string");
    }
    out.checkFallbackModel = rec.checkFallbackModel;
  }
  if (rec.hint !== undefined) {
    if (typeof rec.hint !== "boolean") {
      throw new Error("skills.hint must be true or false");
    }
    out.hint = rec.hint;
  }
  return out;
}

export interface OperatorConfig {
  instructions?: string;
  provider?: string;
  fallback?: string[];
  providers?: Record<string, ProviderConfig>;
  approvals?: { allow?: string[] };
  quota?: QuotaConfig;
  pricing?: PricingConfig;
  tools?: ToolsConfig;
  permissions?: PartialPermTable;
  reviewer?: ReviewerConfig;
  skills?: SkillsConfig;
  guides?: GuidesConfig;
  update?: UpdateConfig;
  codeGraph?: CodeGraphConfig;
  codeMode?: CodeModeConfig;
  context?: ContextConfig;
}

export interface ConfigFile {
  path: string;
  text: string;
  config: OperatorConfig;
  warnings: string[];
}

export function userConfigPath(): string {
  return process.env[USER_CONFIG_ENV] || join(homedir(), APP_DIR, "config.json");
}

export function projectConfigPath(projectRoot: string): string {
  return join(projectRoot, APP_DIR, "config.json");
}

export function localConfigPath(projectRoot: string): string {
  return join(projectRoot, APP_DIR, "config.local.json");
}

function parseQuotaSources(path: string, raw: unknown, warnings: string[]): Record<string, QuotaSourceConfig> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error(`operator config ${path}: quota.sources must be an object`);
  }
  const sources: Record<string, QuotaSourceConfig> = {};
  for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
    if (UNSAFE_KEYS.has(name)) {
      throw new Error(`operator config ${path}: quota.sources.${name} is not allowed`);
    }
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`operator config ${path}: quota.sources.${name} must be an object`);
    }
    const stored: QuotaSourceConfig = {};
    for (const [field, fieldValue] of Object.entries(entry as Record<string, unknown>)) {
      if (field === "enabled") {
        if (typeof fieldValue !== "boolean") {
          throw new Error(`operator config ${path}: quota.sources.${name}.enabled must be a boolean`);
        }
        stored.enabled = fieldValue;
      } else if (field === "token") {
        if (typeof fieldValue !== "string" || fieldValue.trim().length === 0) {
          throw new Error(`operator config ${path}: quota.sources.${name}.token must be a non-empty string`);
        }
        stored.token = fieldValue;
      } else {
        warnings.push(`operator config ${path}: unknown key "quota.sources.${name}.${field}" ignored`);
      }
    }
    sources[name] = stored;
  }
  return sources;
}

export function readConfigFile(path: string, readPath = path, layer: "user" | "project" = "user"): ConfigFile | null {
  if (!existsSync(readPath)) {
    return null;
  }
  const text = readFileSync(readPath, "utf8");
  let value: unknown;
  try {
    value = parseJsonc(text);
  } catch {
    throw new Error(`operator config ${path}: invalid JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`operator config ${path}: must be a JSON object`);
  }
  const record = value as Record<string, unknown>;
  const warnings: string[] = [];
  for (const key of Object.keys(record)) {
    if (key === "instructions" || key === "provider" || key === "fallback" || key === "providers" || key === "approvals" || key === "quota" || key === "pricing" || key === "tools" || key === "permissions" || key === "reviewer" || key === "skills" || key === "guides" || key === "mcp" || key === "hooks" || key === "update" || key === "codeGraph" || key === "codeMode" || key === "context") {
      continue;
    }
    if (key === "$schema") {
      continue;
    }
    warnings.push(`operator config ${path}: unknown key "${key}" ignored`);
  }
  const config: OperatorConfig = {};
  if ("instructions" in record) {
    if (typeof record.instructions !== "string") {
      throw new Error(`operator config ${path}: instructions must be a string`);
    }
    if (containsSecretValue(record.instructions)) {
      throw new Error(`operator config ${path}: instructions holds a secret value`);
    }
    config.instructions = record.instructions;
  }
  if ("provider" in record) {
    const provider = record.provider;
    if (typeof provider !== "string" || provider.trim().length === 0) {
      throw new Error(`operator config ${path}: provider must be a non-empty string`);
    }
    config.provider = provider;
  }
  if ("fallback" in record) {
    const fallback = record.fallback;
    if (!Array.isArray(fallback) || fallback.some((entry) => typeof entry !== "string")) {
      throw new Error(`operator config ${path}: fallback must be an array of strings`);
    }
    config.fallback = [...(fallback as string[])];
  }
  if ("providers" in record) {
    const providers = record.providers;
    if (typeof providers !== "object" || providers === null || Array.isArray(providers)) {
      throw new Error(`operator config ${path}: providers must be an object`);
    }
    const out: Record<string, ProviderConfig> = {};
    for (const [name, entry] of Object.entries(providers as Record<string, unknown>)) {
      if (UNSAFE_KEYS.has(name)) {
        throw new Error(`operator config ${path}: providers.${name} is not allowed`);
      }
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw new Error(`operator config ${path}: providers.${name} must be an object`);
      }
      const known = ["baseUrl", "model", "apiKey", "dialect"];
      const effortLevels = new Set(["low", "medium", "high", "xhigh", "max"]);
      const stored: ProviderConfig = {};
      for (const [field, fieldValue] of Object.entries(entry as Record<string, unknown>)) {
        if (field === "imageInput") {
          if (typeof fieldValue !== "boolean") {
            throw new Error(`operator config ${path}: providers.${name}.imageInput must be a boolean`);
          }
          stored.imageInput = fieldValue;
          continue;
        }
        if (field === "effort") {
          if (typeof fieldValue !== "string" || !effortLevels.has(fieldValue)) {
            throw new Error(`operator config ${path}: providers.${name}.effort must be one of low, medium, high, xhigh, max`);
          }
          stored.effort = fieldValue as EffortLevel;
          continue;
        }
        if (field === "effectiveWindow") {
          if (typeof fieldValue !== "number" || !Number.isSafeInteger(fieldValue) || fieldValue < MIN_SOFT_WINDOW) {
            throw new Error(`operator config ${path}: providers.${name}.effectiveWindow must be a safe integer >= 1000`);
          }
          stored.effectiveWindow = fieldValue;
          continue;
        }
        if (field === "softWindow") {
          stored.softWindow = parsePositiveWindow(path, `providers.${name}.softWindow`, fieldValue);
          continue;
        }
        if (field === "maxOutputTokens") {
          if (typeof fieldValue !== "number" || !Number.isInteger(fieldValue) || fieldValue < 1) {
            throw new Error(`operator config ${path}: providers.${name}.maxOutputTokens must be a positive integer`);
          }
          stored.maxOutputTokens = fieldValue;
          continue;
        }
        if (!known.includes(field)) {
          warnings.push(`operator config ${path}: unknown key "providers.${name}.${field}" ignored`);
          continue;
        }
        if (typeof fieldValue !== "string") {
          throw new Error(`operator config ${path}: providers.${name}.${field} must be a string`);
        }
        (stored as Record<string, string>)[field] = fieldValue;
      }
      out[name] = stored;
    }
    config.providers = out;
  }
  if ("approvals" in record) {
    const approvals = record.approvals;
    if (typeof approvals !== "object" || approvals === null || Array.isArray(approvals)) {
      throw new Error(`operator config ${path}: approvals must be an object`);
    }
    const approvalsRecord = approvals as Record<string, unknown>;
    const stored: { allow?: string[] } = {};
    for (const key of Object.keys(approvalsRecord)) {
      if (key !== "allow") {
        warnings.push(`operator config ${path}: unknown key "approvals.${key}" ignored`);
        continue;
      }
      const allow = approvalsRecord.allow;
      if (!Array.isArray(allow) || allow.some((entry) => typeof entry !== "string")) {
        throw new Error(`operator config ${path}: approvals.allow must be an array of strings`);
      }
      stored.allow = [...(allow as string[])];
    }
    config.approvals = stored;
  }
  if ("quota" in record) {
    const quota = record.quota;
    if (typeof quota !== "object" || quota === null || Array.isArray(quota)) {
      throw new Error(`operator config ${path}: quota must be an object`);
    }
    const stored: QuotaConfig = {};
    for (const [field, fieldValue] of Object.entries(quota as Record<string, unknown>)) {
      if (field === "stopAtPercent") {
        if (typeof fieldValue !== "number" || !Number.isFinite(fieldValue) || fieldValue < 1 || fieldValue > 100) {
          throw new Error(`operator config ${path}: quota.stopAtPercent must be a finite number in 1..100`);
        }
        stored.stopAtPercent = fieldValue;
      } else if (field === "minBalance") {
        if (typeof fieldValue !== "number" || !Number.isFinite(fieldValue) || fieldValue < 0) {
          throw new Error(`operator config ${path}: quota.minBalance must be a finite number >= 0`);
        }
        stored.minBalance = fieldValue;
      } else if (field === "everyTurns") {
        if (typeof fieldValue !== "number" || !Number.isInteger(fieldValue) || fieldValue < 1) {
          throw new Error(`operator config ${path}: quota.everyTurns must be an integer >= 1`);
        }
        stored.everyTurns = fieldValue;
      } else if (field === "enabled") {
        if (typeof fieldValue !== "boolean") {
          throw new Error(`operator config ${path}: quota.enabled must be a boolean`);
        }
        stored.enabled = fieldValue;
      } else if (field === "sources") {
        stored.sources = parseQuotaSources(path, fieldValue, warnings);
      } else {
        warnings.push(`operator config ${path}: unknown key "quota.${field}" ignored`);
      }
    }
    config.quota = stored;
  }
  if ("pricing" in record) {
    config.pricing = parsePricingConfig(path, record.pricing, warnings);
  }
  if ("permissions" in record) {
    config.permissions = parsePermissions(record.permissions, `operator config ${path}`);
  }
  if ("reviewer" in record) {
    try {
      config.reviewer = resolveReviewerConfig(record.reviewer);
    } catch (e) {
      throw new Error(`operator config ${path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if ("skills" in record) {
    if (layer === "project") {
      warnings.push(`operator config ${path}: skills is only read from the user file, ignored`);
    } else {
      try {
        config.skills = resolveSkillsConfig(record.skills);
      } catch (e) {
        throw new Error(`operator config ${path}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  if ("tools" in record) {
    const tools = record.tools;
    if (typeof tools !== "object" || tools === null || Array.isArray(tools)) {
      throw new Error(`operator config ${path}: tools must be an object`);
    }
    const stored: ToolsConfig = {};
    for (const [field, fieldValue] of Object.entries(tools as Record<string, unknown>)) {
      if (field === "outputBudget") {
        if (typeof fieldValue !== "number" || !Number.isInteger(fieldValue) || fieldValue < 1) {
          throw new Error(`operator config ${path}: tools.outputBudget must be a positive integer`);
        }
        stored.outputBudget = fieldValue;
      } else {
        warnings.push(`operator config ${path}: unknown key "tools.${field}" ignored`);
      }
    }
    config.tools = stored;
  }
  if (config.providers) {
    for (const p of Object.values(config.providers)) {
      if (p.apiKey) registerLoadedSecret(p.apiKey);
    }
  }
  if (config.quota?.sources) {
    for (const s of Object.values(config.quota.sources)) {
      if (s.token) registerLoadedSecret(s.token);
    }
  }
  if ("update" in record) {
    const update = record.update;
    if (typeof update !== "object" || update === null || Array.isArray(update)) {
      throw new Error(`operator config ${path}: update must be an object`);
    }
    const stored: UpdateConfig = {};
    for (const [field, fieldValue] of Object.entries(update as Record<string, unknown>)) {
      if (field === "manifestUrl") {
        if (typeof fieldValue !== "string" || fieldValue.trim().length === 0) {
          throw new Error(`operator config ${path}: update.manifestUrl must be a non-empty string`);
        }
        try {
          new URL(fieldValue);
        } catch {
          throw new Error(`operator config ${path}: update.manifestUrl must be a valid URL`);
        }
        try {
          assertHttpsOrLoopback(fieldValue);
        } catch {
          throw new Error(`operator config ${path}: update.manifestUrl must be https (loopback http is allowed)`);
        }
        stored.manifestUrl = fieldValue;
      } else {
        warnings.push(`operator config ${path}: unknown key "update.${field}" ignored`);
      }
    }
    config.update = stored;
  }
  if ("codeGraph" in record) config.codeGraph = parseCodeGraph(path, record.codeGraph, warnings);
  if ("codeMode" in record) config.codeMode = parseCodeMode(path, record.codeMode, warnings);
  if ("context" in record) config.context = parseContextConfig(path, record.context, warnings);
  if ("guides" in record) {
    if (layer === "project") {
      warnings.push(`operator config ${path}: guides is only read from the user file, ignored`);
    } else {
      config.guides = parseGuidesConfig(path, record.guides, warnings);
    }
  }
  return { path, text, config, warnings };
}

export function mergeConfigs(...layers: (OperatorConfig | null)[]): OperatorConfig {
  const parts: string[] = [];
  let provider: string | undefined;
  let fallback: string[] | undefined;
  let providers: Record<string, ProviderConfig> | undefined;
  let approvalsSeen = false;
  let approvalsAllowSeen = false;
  const approvalsAllow: string[] = [];
  const approvalsAllowKnown = new Set<string>();
  let quota: QuotaConfig | undefined;
  let pricing: PricingConfig | undefined;
  let toolsOutputBudget: number | undefined;
  let permissions: PartialPermTable | undefined;
  let reviewer: ReviewerConfig | undefined;
  let skills: SkillsConfig | undefined;
  let guides: GuidesConfig | undefined;
  let updateManifestUrl: string | undefined;
  let codeGraph: CodeGraphConfig | undefined;
  let codeMode: CodeModeConfig | undefined;
  let context: ContextConfig | undefined;
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.instructions) parts.push(layer.instructions);
    if (layer.provider !== undefined) provider = layer.provider;
    if (layer.fallback !== undefined) fallback = layer.fallback;
    if (layer.providers !== undefined) {
      providers ??= {};
      for (const [name, p] of Object.entries(layer.providers)) {
        if (!UNSAFE_KEYS.has(name)) providers[name] = { ...providers[name], ...p };
      }
    }
    if (layer.approvals !== undefined) {
      approvalsSeen = true;
      if (layer.approvals.allow !== undefined) approvalsAllowSeen = true;
      for (const entry of layer.approvals.allow ?? []) {
        if (!approvalsAllowKnown.has(entry)) {
          approvalsAllowKnown.add(entry);
          approvalsAllow.push(entry);
        }
      }
    }
    if (layer.quota !== undefined) {
      let sources = quota?.sources;
      if (layer.quota.sources !== undefined) {
        sources = { ...sources };
        for (const [name, s] of Object.entries(layer.quota.sources)) {
          if (!UNSAFE_KEYS.has(name)) sources[name] = { ...sources[name], ...s };
        }
      }
      quota = { ...quota, ...layer.quota, ...(sources !== undefined ? { sources } : {}) };
    }
    if (layer.pricing !== undefined) {
      pricing = mergePricingConfig(pricing, layer.pricing);
    }
    if (layer.tools?.outputBudget !== undefined) {
      toolsOutputBudget = layer.tools.outputBudget;
    }
    if (layer.permissions !== undefined) {
      permissions ??= {};
      for (const [mode, cats] of Object.entries(layer.permissions) as [PermMode, PartialPermTable[PermMode]][]) {
        if (!cats) continue;
        for (const [cat, value] of Object.entries(cats) as [PermCategory, PermValue][]) {
          (permissions[mode] ??= {})[cat] = value;
        }
      }
    }
    if (layer.reviewer !== undefined) {
      reviewer = { ...reviewer, ...layer.reviewer };
    }
    if (layer.skills !== undefined) {
      skills = { ...skills, ...layer.skills };
    }
    if (layer.guides !== undefined) guides = mergeGuidesConfig(guides, layer.guides);
    if (layer.update?.manifestUrl !== undefined) {
      updateManifestUrl = layer.update.manifestUrl;
    }
    if (layer.codeGraph !== undefined) codeGraph = mergeCodeGraph(codeGraph, layer.codeGraph);
    if (layer.codeMode !== undefined) codeMode = { ...codeMode, ...layer.codeMode };
    if (layer.context !== undefined) context = { ...context, ...layer.context };
  }
  const out: OperatorConfig = {};
  if (parts.length > 0) out.instructions = parts.join("\n\n");
  if (provider !== undefined) out.provider = provider;
  if (fallback !== undefined) out.fallback = [...fallback];
  if (providers !== undefined) out.providers = providers;
  if (approvalsSeen) out.approvals = approvalsAllowSeen ? { allow: approvalsAllow } : {};
  if (quota !== undefined) out.quota = quota;
  if (pricing !== undefined) out.pricing = pricing;
  if (toolsOutputBudget !== undefined) out.tools = { outputBudget: toolsOutputBudget };
  if (permissions !== undefined) out.permissions = permissions;
  if (reviewer !== undefined) out.reviewer = reviewer;
  if (skills !== undefined) out.skills = skills;
  if (guides !== undefined) out.guides = guides;
  if (updateManifestUrl !== undefined) out.update = { manifestUrl: updateManifestUrl };
  if (codeGraph !== undefined) out.codeGraph = codeGraph;
  if (codeMode !== undefined) out.codeMode = codeMode;
  if (context !== undefined) out.context = context;
  return out;
}
