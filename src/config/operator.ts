import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { containsSecretValue } from "../core/state-dir.ts";

export interface OperatorConfig {
  instructions?: string;
  fallback?: string[];
}

export interface ConfigFile {
  path: string;
  text: string;
  config: OperatorConfig;
}

export function userConfigPath(): string {
  return process.env.LMA_USER_CONFIG || join(homedir(), ".local-model-agent", "config.json");
}

export function projectConfigPath(projectRoot: string): string {
  return join(projectRoot, ".local-model-agent", "config.json");
}

export function readConfigFile(path: string): ConfigFile | null {
  if (!existsSync(path)) {
    return null;
  }
  const text = readFileSync(path, "utf8");
  if (containsSecretValue(text)) {
    throw new Error(`operator config ${path}: holds a secret value`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`operator config ${path}: invalid JSON`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`operator config ${path}: must be a JSON object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "instructions" && key !== "fallback") {
      throw new Error(`operator config ${path}: unknown key "${key}"`);
    }
  }
  const config: OperatorConfig = {};
  if ("instructions" in record) {
    if (typeof record.instructions !== "string") {
      throw new Error(`operator config ${path}: instructions must be a string`);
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
  return { path, text, config };
}

export function mergeConfigs(user: OperatorConfig | null, project: OperatorConfig | null): OperatorConfig {
  const parts: string[] = [];
  if (user?.instructions !== undefined && user.instructions !== "") {
    parts.push(user.instructions);
  }
  if (project?.instructions !== undefined && project.instructions !== "") {
    parts.push(project.instructions);
  }
  const fallback = project?.fallback ?? user?.fallback;
  const out: OperatorConfig = {};
  if (parts.length > 0) {
    out.instructions = parts.join("\n\n");
  }
  if (fallback !== undefined) {
    out.fallback = [...fallback];
  }
  return out;
}
