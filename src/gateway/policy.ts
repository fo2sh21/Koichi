import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { APP_DIR } from "../core/app-name.ts";
import { sha256Hex, writeTmpThenRename } from "../core/state-dir.ts";
import { resolveInRoot, statRegular } from "../tools/contracts.ts";
import { parsePermissions, type PartialPermTable } from "./permissions/config.ts";

export interface PolicyGrant {
  tool: string;
  grantKey: string;
  argHash?: string;
  taint?: boolean;
}

export interface ProjectGrants {
  sha256: string;
  grants: readonly PolicyGrant[];
}

export interface PolicyFileOk {
  path: string;
  text: string;
  sha256: string;
  grants: PolicyGrant[];
  permissions?: PartialPermTable;
}

export type ReadPolicyFileResult =
  | { status: "missing" }
  | { status: "invalid"; reason: string }
  | ({ status: "ok" } & PolicyFileOk);

export type LoadProjectPolicyResult =
  | { status: "none" }
  | { status: "approved"; sha256: string; grants: PolicyGrant[]; permissions?: PartialPermTable }
  | { status: "ignored"; reason: string };

export function policyFilePath(projectRoot: string): string {
  return join(projectRoot, APP_DIR, "policy.json");
}

export function policyStorePath(stateDir: string): string {
  return join(stateDir, "policy-approvals.json");
}

function projectKey(projectRoot: string): string {
  try {
    return realpathSync(resolve(projectRoot));
  } catch {
    return resolve(projectRoot);
  }
}

function parsePolicyGrants(displayPath: string, value: unknown): { grants: PolicyGrant[]; permissions?: PartialPermTable } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`policy ${displayPath}: must be a JSON object`);
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (key !== "version" && key !== "grants" && key !== "permissions") {
      throw new Error(`policy ${displayPath}: unknown key "${key}"`);
    }
  }
  if (record.version !== 1) {
    throw new Error(`policy ${displayPath}: version must be 1`);
  }
  if (!Array.isArray(record.grants)) {
    throw new Error(`policy ${displayPath}: grants must be an array`);
  }
  const grants: PolicyGrant[] = [];
  for (let i = 0; i < record.grants.length; i++) {
    const entry = record.grants[i];
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`policy ${displayPath}: grants[${i}] must be an object`);
    }
    const rec = entry as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      if (key !== "tool" && key !== "grantKey" && key !== "argHash" && key !== "taint") {
        throw new Error(`policy ${displayPath}: grants[${i}] unknown key "${key}"`);
      }
    }
    if (typeof rec.tool !== "string" || rec.tool.length === 0) {
      throw new Error(`policy ${displayPath}: grants[${i}].tool must be a non-empty string`);
    }
    if (typeof rec.grantKey !== "string" || rec.grantKey.length === 0) {
      throw new Error(`policy ${displayPath}: grants[${i}].grantKey must be a non-empty string`);
    }
    if (rec.argHash !== undefined && (typeof rec.argHash !== "string" || !/^[0-9a-f]{64}$/.test(rec.argHash))) {
      throw new Error(`policy ${displayPath}: grants[${i}].argHash must be a 64-char hex sha256 string`);
    }
    if (rec.taint !== undefined && typeof rec.taint !== "boolean") {
      throw new Error(`policy ${displayPath}: grants[${i}].taint must be a boolean`);
    }
    grants.push({
      tool: rec.tool,
      grantKey: rec.grantKey,
      ...(rec.argHash !== undefined ? { argHash: rec.argHash as string } : {}),
      ...(rec.taint !== undefined ? { taint: rec.taint as boolean } : {}),
    });
  }
  if (record.permissions === undefined) return { grants };
  return { grants, permissions: parsePermissions(record.permissions, `policy ${displayPath}`) };
}

export function readPolicyFile(projectRoot: string): ReadPolicyFileResult {
  const displayPath = policyFilePath(projectRoot);
  const rootAbs = resolve(projectRoot);
  if (!existsSync(rootAbs)) return { status: "missing" };
  const res = resolveInRoot(rootAbs, join(APP_DIR, "policy.json"));
  if (res.status === "missing") return { status: "missing" };
  if (res.status === "escape") {
    return { status: "invalid", reason: `policy ${displayPath}: symlink or outside-root path refused` };
  }
  if (res.status === "unreadable") {
    return { status: "invalid", reason: `policy ${displayPath}: ${res.detail}` };
  }
  if (!statRegular(res.abs)) {
    return { status: "invalid", reason: `policy ${displayPath}: not a regular file` };
  }
  const bytes = readFileSync(res.abs);
  const text = bytes.toString("utf8");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { status: "invalid", reason: `policy ${displayPath}: invalid JSON` };
  }
  try {
    const parsed = parsePolicyGrants(displayPath, value);
    return {
      status: "ok",
      path: displayPath,
      text,
      sha256: sha256Hex(bytes),
      grants: parsed.grants,
      ...(parsed.permissions !== undefined ? { permissions: parsed.permissions } : {}),
    };
  } catch (e) {
    return { status: "invalid", reason: e instanceof Error ? e.message : String(e) };
  }
}

function readStore(stateDir: string): Record<string, unknown> {
  const path = policyStorePath(stateDir);
  if (!existsSync(path)) return {};
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`policy approvals store ${path}: invalid`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`policy approvals store ${path}: invalid`);
  }
  return value as Record<string, unknown>;
}

function requireRegistryVersion(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error("registryVersion must be a non-empty string");
  }
  return value;
}

export function approvePolicy(stateDir: string, projectRoot: string, registryVersion: string): PolicyFileOk {
  requireRegistryVersion(registryVersion);
  const read = readPolicyFile(projectRoot);
  if (read.status === "missing") {
    throw new Error(`policy ${policyFilePath(projectRoot)}: not found`);
  }
  if (read.status === "invalid") {
    throw new Error(read.reason);
  }
  const store = readStore(stateDir);
  store[projectKey(projectRoot)] = { sha256: read.sha256, registryVersion };
  writeTmpThenRename(`${policyStorePath(stateDir)}.tmp-${process.pid}`, policyStorePath(stateDir), Buffer.from(JSON.stringify(store, null, 2) + "\n", "utf8"), 0o600);
  return {
    path: read.path,
    text: read.text,
    sha256: read.sha256,
    grants: read.grants,
    ...(read.permissions !== undefined ? { permissions: read.permissions } : {}),
  };
}

export function loadProjectPolicy(stateDir: string, projectRoot: string, registryVersion: string): LoadProjectPolicyResult {
  const read = readPolicyFile(projectRoot);
  if (read.status === "missing") return { status: "none" };
  if (read.status === "invalid") return { status: "ignored", reason: `invalid policy file: ${read.reason}` };
  const entry = readStore(stateDir)[projectKey(projectRoot)];
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
    return { status: "ignored", reason: "not approved" };
  }
  const stored = entry as Record<string, unknown>;
  if (typeof stored.sha256 !== "string" || typeof stored.registryVersion !== "string") {
    return { status: "ignored", reason: "not approved" };
  }
  if (stored.sha256 !== read.sha256) {
    return { status: "ignored", reason: "changed since approval" };
  }
  if (stored.registryVersion !== registryVersion) {
    return { status: "ignored", reason: "registry changed since approval" };
  }
  return {
    status: "approved",
    sha256: read.sha256,
    grants: read.grants,
    ...(read.permissions !== undefined ? { permissions: read.permissions } : {}),
  };
}
