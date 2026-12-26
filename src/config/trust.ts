import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { APP_DIR } from "../core/app-name.ts";
import { sha256Hex, writeTmpThenRename } from "../core/state-dir.ts";
import { resolveInRoot, statRegular } from "../tools/contracts.ts";
import { mergeConfigs, localConfigPath, projectConfigPath, readConfigFile, userConfigPath } from "./operator.ts";
import type { ConfigFile, OperatorConfig } from "./operator.ts";
import { stripProjectOnlyUnsafe } from "./code-graph-config.ts";

export interface LoadedOperatorConfig {
  config: OperatorConfig;
  warnings: string[];
  untrustedProject: { path: string; sha256: string; text: string; files: { path: string; text: string }[] } | null;
  projectConfigErrors?: string[];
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

function resolveProjectConfig(
  projectRoot: string,
  relPath: string,
  displayPath: string,
): { status: "ok"; abs: string; displayPath: string } | { status: "missing" } | { status: "rejected"; reason: string } {
  const rootAbs = resolve(projectRoot);
  if (!existsSync(rootAbs)) return { status: "missing" };
  const res = resolveInRoot(rootAbs, relPath);
  if (res.status === "missing") return { status: "missing" };
  if (res.status === "escape") {
    return { status: "rejected", reason: `operator config ${displayPath}: symlink or outside-root path refused` };
  }
  if (res.status === "unreadable") {
    return { status: "rejected", reason: `operator config ${displayPath}: ${res.detail}` };
  }
  if (!statRegular(res.abs)) {
    return { status: "rejected", reason: `operator config ${displayPath}: not a regular file` };
  }
  return { status: "ok", abs: res.abs, displayPath };
}

export function loadOperatorConfig(o: { stateDir: string; projectRoot: string; userPath?: string }): LoadedOperatorConfig {
  const user = readConfigFile(o.userPath ?? userConfigPath());
  const userWarnings = user?.warnings ?? [];
  const candidates = [
    resolveProjectConfig(o.projectRoot, join(APP_DIR, "config.json"), projectConfigPath(o.projectRoot)),
    resolveProjectConfig(o.projectRoot, join(APP_DIR, "config.local.json"), localConfigPath(o.projectRoot)),
  ];
  if (candidates.every((c) => c.status === "missing")) {
    return { config: mergeConfigs(user?.config ?? null), warnings: userWarnings, untrustedProject: null };
  }
  const store = readStore(o.stateDir);
  const key = projectKey(o.projectRoot);
  const trustEntry = Object.hasOwn(store, key) ? store[key] : undefined;
  if (typeof trustEntry === "string" && trustEntry.length > 0) {
    const projectFiles = candidates
      .map((c) => {
        if (c.status === "missing") return null;
        if (c.status === "rejected") throw new Error(c.reason);
        return readConfigFile(c.displayPath, c.abs);
      })
      .filter((f): f is ConfigFile => f !== null);
    if (projectFiles.length === 0) {
      return { config: mergeConfigs(user?.config ?? null), warnings: userWarnings, untrustedProject: null };
    }
    const shared = projectConfigPath(o.projectRoot);
    const ruleWarnings: string[] = [];
    const layers = projectFiles.map((f) => {
      let cfg = f.config;
      if (cfg.permissions !== undefined) {
        ruleWarnings.push(`operator config ${f.path}: permissions is only read from the user file or .koichi/policy.json, ignored`);
        const { permissions: _perm, ...rest } = cfg;
        cfg = rest;
      }
      if (cfg.skills !== undefined) {
        ruleWarnings.push(`operator config ${f.path}: skills is only read from the user file, ignored`);
        const { skills: _skills, ...rest } = cfg;
        cfg = rest;
      }
      if (cfg.guides !== undefined) {
        ruleWarnings.push(`operator config ${f.path}: guides is only read from the user file, ignored`);
        const { guides: _guides, ...rest } = cfg;
        cfg = rest;
      }
      if (cfg.reviewer?.fewerStops !== undefined) {
        ruleWarnings.push(`operator config ${f.path}: reviewer.fewerStops is only read from the user file, ignored`);
        const { fewerStops: _own, ...reviewer } = cfg.reviewer;
        cfg = { ...cfg, reviewer };
      }
      if (cfg.update?.manifestUrl !== undefined) {
        ruleWarnings.push(`operator config ${f.path}: update.manifestUrl is only read from the user file, ignored`);
        const { manifestUrl: _ignored, ...restUpdate } = cfg.update;
        if (Object.keys(restUpdate).length > 0) {
          cfg = { ...cfg, update: restUpdate };
        } else {
          const { update: _dropped, ...rest } = cfg;
          cfg = rest;
        }
      }
      if (cfg.codeGraph !== undefined) cfg = { ...cfg, codeGraph: stripProjectOnlyUnsafe(cfg.codeGraph, f.path, ruleWarnings) };
      if (f.path !== shared || cfg.approvals === undefined) return cfg;
      ruleWarnings.push(`operator config ${f.path}: approvals is only read from the user file or config.local.json, ignored`);
      const { approvals: _dropped, ...rest } = cfg;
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
  for (const c of candidates) {
    if (c.status === "missing") continue;
    if (c.status === "rejected") {
      skipWarnings.push(c.reason);
      continue;
    }
    try {
      const f = readConfigFile(c.displayPath, c.abs);
      if (f) projectFiles.push(f);
    } catch (e) {
      skipWarnings.push(e instanceof Error ? e.message : String(e));
    }
  }
  const errorExtras = skipWarnings.length > 0 ? { projectConfigErrors: skipWarnings } : {};
  if (projectFiles.length === 0) {
    return {
      config: mergeConfigs(user?.config ?? null),
      warnings: [...userWarnings, ...skipWarnings],
      untrustedProject: null,
      ...errorExtras,
    };
  }
  const first = projectFiles[0]!;
  return {
    config: mergeConfigs(user?.config ?? null),
    warnings: [...userWarnings, ...skipWarnings],
    untrustedProject: { path: first.path, sha256: sha256Hex(first.text), text: first.text, files: projectFiles.map((f) => ({ path: f.path, text: f.text })) },
    ...errorExtras,
  };
}
