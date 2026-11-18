import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { sha256Hex, writeTmpThenRename } from "../core/state-dir.ts";
import { mergeConfigs, projectConfigPath, readConfigFile, userConfigPath } from "./operator.ts";
import type { OperatorConfig } from "./operator.ts";

export interface LoadedOperatorConfig {
  config: OperatorConfig;
  untrustedProject: { path: string; sha256: string; text: string } | null;
}

export function trustStorePath(stateDir: string): string {
  return join(stateDir, "trusted-configs.json");
}

function projectKey(projectRoot: string): string {
  try {
    return realpathSync(resolve(projectRoot));
  } catch {
    return resolve(projectRoot);
  }
}

function readStore(stateDir: string): Record<string, unknown> {
  const path = trustStorePath(stateDir);
  if (!existsSync(path)) {
    return {};
  }
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`trust store ${path}: invalid`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`trust store ${path}: invalid`);
  }
  return value as Record<string, unknown>;
}

export function trustProjectConfig(stateDir: string, projectRoot: string, sha256: string): void {
  mkdirSync(stateDir, { recursive: true });
  const path = trustStorePath(stateDir);
  const store = readStore(stateDir);
  store[projectKey(projectRoot)] = sha256;
  writeTmpThenRename(`${path}.tmp-${process.pid}`, path, Buffer.from(JSON.stringify(store, null, 2) + "\n", "utf8"), 0o600);
}

export function loadOperatorConfig(o: { stateDir: string; projectRoot: string; userPath?: string }): LoadedOperatorConfig {
  const user = readConfigFile(o.userPath ?? userConfigPath());
  const project = readConfigFile(projectConfigPath(o.projectRoot));
  if (!project) {
    return { config: mergeConfigs(user?.config ?? null, null), untrustedProject: null };
  }
  const sha256 = sha256Hex(project.text);
  const store = readStore(o.stateDir);
  if (store[projectKey(o.projectRoot)] === sha256) {
    return { config: mergeConfigs(user?.config ?? null, project.config), untrustedProject: null };
  }
  return {
    config: mergeConfigs(user?.config ?? null, null),
    untrustedProject: { path: project.path, sha256, text: project.text },
  };
}
