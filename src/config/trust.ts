import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { sha256Hex, writeTmpThenRename } from "../core/state-dir.ts";
import { mergeConfigs, localConfigPath, projectConfigPath, readConfigFile, userConfigPath } from "./operator.ts";
import type { ConfigFile, OperatorConfig } from "./operator.ts";

export interface LoadedOperatorConfig {
  config: OperatorConfig;
  warnings: string[];
  untrustedProject: { path: string; sha256: string; text: string; files: { path: string; text: string }[] } | null;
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
  const userWarnings = user?.warnings ?? [];
  const candidatePaths = [projectConfigPath(o.projectRoot), localConfigPath(o.projectRoot)];
  if (!candidatePaths.some((p) => existsSync(p))) {
    return { config: mergeConfigs(user?.config ?? null), warnings: userWarnings, untrustedProject: null };
  }
  const store = readStore(o.stateDir);
  if (store[projectKey(o.projectRoot)] !== undefined) {
    const projectFiles = candidatePaths.map((p) => readConfigFile(p)).filter((f): f is ConfigFile => f !== null);
    if (projectFiles.length === 0) {
      return { config: mergeConfigs(user?.config ?? null), warnings: userWarnings, untrustedProject: null };
    }
    const shared = projectConfigPath(o.projectRoot);
    const ruleWarnings: string[] = [];
    const layers = projectFiles.map((f) => {
      if (f.path !== shared || f.config.approvals === undefined) return f.config;
      ruleWarnings.push(`operator config ${f.path}: approvals is only read from the user file or config.local.json, ignored`);
      const { approvals: _dropped, ...rest } = f.config;
      return rest;
    });
    return {
      config: mergeConfigs(user?.config ?? null, ...layers),
      warnings: [...userWarnings, ...projectFiles.flatMap((f) => f.warnings), ...ruleWarnings],
      untrustedProject: null,
    };
  }
  const skipWarnings: string[] = [];
  const projectFiles: ConfigFile[] = [];
  for (const p of candidatePaths) {
    try {
      const f = readConfigFile(p);
      if (f) projectFiles.push(f);
    } catch (e) {
      skipWarnings.push(e instanceof Error ? e.message : String(e));
    }
  }
  if (projectFiles.length === 0) {
    return { config: mergeConfigs(user?.config ?? null), warnings: [...userWarnings, ...skipWarnings], untrustedProject: null };
  }
  const first = projectFiles[0]!;
  return {
    config: mergeConfigs(user?.config ?? null),
    warnings: [...userWarnings, ...skipWarnings],
    untrustedProject: { path: first.path, sha256: sha256Hex(first.text), text: first.text, files: projectFiles.map((f) => ({ path: f.path, text: f.text })) },
  };
}
