import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { policyFilePaths } from "../path-policy.ts";

export interface PolicyFileEntry {
  path: string;
  existed: boolean;
  sha256: string | null;
  bytes: Buffer | null;
}

export interface PolicySnapshot {
  projectRoot: string;
  entries: PolicyFileEntry[];
}

function readEntry(path: string): PolicyFileEntry {
  let bytes: Buffer | null = null;
  try {
    bytes = readFileSync(path);
  } catch {
    return { path, existed: false, sha256: null, bytes: null };
  }
  return { path, existed: true, sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
}

export function snapshotPolicyFiles(projectRoot: string, stateDir?: string): PolicySnapshot {
  return { projectRoot, entries: policyFilePaths(projectRoot, stateDir).map(readEntry) };
}

export type PolicyChangeKind = "modified" | "created" | "deleted";

export interface PolicyTamper {
  path: string;
  change: PolicyChangeKind;
}

export function diffPolicySnapshot(snap: PolicySnapshot): PolicyTamper[] {
  const out: PolicyTamper[] = [];
  for (const entry of snap.entries) {
    let current: PolicyFileEntry;
    try {
      current = readEntry(entry.path);
    } catch {
      continue;
    }
    if (!entry.existed && !current.existed) continue;
    if (!entry.existed && current.existed) {
      out.push({ path: entry.path, change: "created" });
    } else if (entry.existed && !current.existed) {
      out.push({ path: entry.path, change: "deleted" });
    } else if (entry.sha256 !== current.sha256) {
      out.push({ path: entry.path, change: "modified" });
    }
  }
  return out;
}

export interface PolicyRestoreResult {
  restored: string[];
  errors: string[];
}

export function revertPolicyTamper(snap: PolicySnapshot, tamper: readonly PolicyTamper[]): PolicyRestoreResult {
  const byPath = new Map(snap.entries.map((e) => [e.path, e]));
  const restored: string[] = [];
  const errors: string[] = [];
  for (const t of tamper) {
    const entry = byPath.get(t.path);
    if (!entry) continue;
    try {
      if (entry.existed && entry.bytes) {
        mkdirSync(dirname(entry.path), { recursive: true });
        writeFileSync(entry.path, entry.bytes);
      } else {
        rmSync(entry.path, { force: true });
      }
      restored.push(t.path);
    } catch (e) {
      errors.push(`${t.path}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { restored, errors };
}

export function isTamperCheckedRunCmd(
  toolName: string,
  args: unknown,
  classificationReadOnly: boolean | undefined,
): boolean {
  if (toolName !== "run_cmd") return false;
  if (typeof args !== "object" || args === null) return false;
  const command = (args as Record<string, unknown>).command;
  if (typeof command !== "string" || command.length === 0) return false;
  return classificationReadOnly === false;
}

export interface BackgroundPolicyWatch {
  runId: string;
  projectRoot: string;
  snap: PolicySnapshot;
  humanApproved: boolean;
  eventLogged: boolean;
  exitTamper: PolicyTamper[];
}

const watches = new Map<string, BackgroundPolicyWatch>();

export function registerBackgroundPolicyWatch(handle: string, watch: BackgroundPolicyWatch): void {
  watches.set(handle, watch);
}

export function getBackgroundPolicyWatch(handle: string): BackgroundPolicyWatch | undefined {
  return watches.get(handle);
}

export function dropBackgroundPolicyWatch(handle: string): void {
  watches.delete(handle);
}

export function pendingBackgroundPolicyWatches(): Array<{ handle: string; watch: BackgroundPolicyWatch }> {
  return [...watches.entries()].map(([handle, watch]) => ({ handle, watch }));
}

export function checkPolicyWatchAtExit(handle: string): PolicyTamper[] {
  const watch = watches.get(handle);
  if (!watch || watch.humanApproved) return [];
  let tamper: PolicyTamper[] = [];
  try {
    tamper = diffPolicySnapshot(watch.snap);
  } catch {
    return [];
  }
  if (tamper.length > 0) revertPolicyTamper(watch.snap, tamper);
  watch.exitTamper = tamper;
  return tamper;
}
