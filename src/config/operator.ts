import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { APP_DIR, USER_CONFIG_ENV } from "../core/app-name.ts";
import { containsSecretValue } from "../core/state-dir.ts";
import { parseJsonc } from "./jsonc.ts";

export interface ProviderConfig {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  dialect?: string;
}

export interface OperatorConfig {
  instructions?: string;
  fallback?: string[];
  providers?: Record<string, ProviderConfig>;
  approvals?: { allow?: string[] };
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

export function readConfigFile(path: string): ConfigFile | null {
  if (!existsSync(path)) {
    return null;
  }
  const text = readFileSync(path, "utf8");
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
    if (key === "instructions" || key === "fallback" || key === "providers" || key === "approvals") {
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
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw new Error(`operator config ${path}: providers.${name} must be an object`);
      }
      const known = ["baseUrl", "model", "apiKey", "dialect"];
      const stored: ProviderConfig = {};
      for (const [field, fieldValue] of Object.entries(entry as Record<string, unknown>)) {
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
  return { path, text, config, warnings };
}

export function mergeConfigs(...layers: (OperatorConfig | null)[]): OperatorConfig {
  const parts: string[] = [];
  let fallback: string[] | undefined;
  let providers: Record<string, ProviderConfig> | undefined;
  let approvalsSeen = false;
  let approvalsAllowSeen = false;
  const approvalsAllow: string[] = [];
  const approvalsAllowKnown = new Set<string>();
  for (const layer of layers) {
    if (!layer) continue;
    if (layer.instructions) parts.push(layer.instructions);
    if (layer.fallback !== undefined) fallback = layer.fallback;
    if (layer.providers !== undefined) {
      providers ??= {};
      for (const [name, p] of Object.entries(layer.providers)) providers[name] = { ...providers[name], ...p };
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
  }
  const out: OperatorConfig = {};
  if (parts.length > 0) out.instructions = parts.join("\n\n");
  if (fallback !== undefined) out.fallback = [...fallback];
  if (providers !== undefined) out.providers = providers;
  if (approvalsSeen) out.approvals = approvalsAllowSeen ? { allow: approvalsAllow } : {};
  return out;
}
