import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { APP_DIR } from "../core/app-name.ts";
import { sha256Hex, writeTmpThenRename } from "../core/state-dir.ts";
import { withStateLock } from "../outside/approvals-lock.ts";
import { resolveInRoot, statRegular } from "../tools/contracts.ts";
import { trustStorePath } from "./trust.ts";

function folderKey(projectRoot: string): string {
  try {
    return realpathSync(resolve(projectRoot));
  } catch {
    return resolve(projectRoot);
  }
}

export function trustedFoldersPath(stateDir: string): string {
  return join(stateDir, "trusted-folders.json");
}

function readJsonObject(path: string, label: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${label} ${path}: damaged`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} ${path}: damaged`);
  }
  return value as Record<string, unknown>;
}

function readFoldersStore(stateDir: string): Record<string, unknown> {
  return readJsonObject(trustedFoldersPath(stateDir), "trusted folders file");
}

function projectConfigState(projectRoot: string): { present: false } | { present: true; hash: string | null } {
  const root = resolve(projectRoot);
  for (const rel of [join(APP_DIR, "config.json"), join(APP_DIR, "config.local.json")]) {
    const found = resolveInRoot(root, rel);
    if (found.status === "missing") continue;
    if (found.status !== "ok" || !statRegular(found.abs)) return { present: true, hash: null };
    try {
      return { present: true, hash: sha256Hex(readFileSync(found.abs, "utf8")) };
    } catch {
      return { present: true, hash: null };
    }
  }
  return { present: false };
}

function trustedByConfig(stateDir: string, projectRoot: string): boolean {
  const path = trustStorePath(stateDir);
  if (!existsSync(path)) return false;
  const store = readJsonObject(path, "trust store");
  const key = folderKey(projectRoot);
  if (!Object.hasOwn(store, key)) return false;
  const entry = store[key];
  if (typeof entry !== "string" || entry.length === 0) return false;
  const config = projectConfigState(projectRoot);
  if (!config.present) return true;
  return config.hash !== null && config.hash === entry;
}

function trustedByFolderStore(stateDir: string, projectRoot: string): boolean {
  const store = readFoldersStore(stateDir);
  const key = folderKey(projectRoot);
  return Object.hasOwn(store, key) && store[key] === true;
}

export function isFolderTrusted(stateDir: string, projectRoot: string): boolean {
  try {
    if (trustedByFolderStore(stateDir, projectRoot)) return true;
  } catch {
    // A damaged store is not trusted.
  }
  try {
    return trustedByConfig(stateDir, projectRoot);
  } catch {
    return false;
  }
}

export function trustFolder(stateDir: string, projectRoot: string): void {
  withStateLock(
    stateDir,
    "trusted-folders.lock",
    "trusted folders are locked by another Koichi process; try again in a moment",
    () => {
      mkdirSync(stateDir, { recursive: true });
      const path = trustedFoldersPath(stateDir);
      const store = readFoldersStore(stateDir);
      store[folderKey(projectRoot)] = true;
      writeTmpThenRename(
        `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`,
        path,
        Buffer.from(JSON.stringify(store, null, 2) + "\n", "utf8"),
        0o600,
      );
    },
  );
}
