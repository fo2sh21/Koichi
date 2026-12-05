import { randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync as fsRenameSync,
  rmdirSync,
  unlinkSync as fsUnlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { containedIn } from "../../tools/paths.ts";
import { readBlob, sha256Hex, writeTmpThenRename } from "../state-dir.ts";
import { writeJournal, type RestoreJournal } from "./restore-journal.ts";
import { checkOpPath } from "./restore-paths.ts";
import type { RestoreOp } from "./restore-plan.ts";

export class RestoreConflictError extends Error {
  paths: string[];
  constructor(paths: string[], message?: string) {
    super(message ?? `restore conflict at ${paths.join(", ")}`);
    this.name = "RestoreConflictError";
    this.paths = paths;
  }
}

export class RestoreLockedError extends Error {
  path: string;
  constructor(path: string, message?: string) {
    super(message ?? `restore file locked: ${path}`);
    this.name = "RestoreLockedError";
    this.path = path;
  }
}

export class RestorePathError extends Error {
  paths: string[];
  constructor(paths: string[], message: string) {
    super(message);
    this.name = "RestorePathError";
    this.paths = paths;
  }
}

export interface RestoreApplyOpts {
  harnessRoot?: string;
  crashAt?: (step: "applying" | "before-op" | "after-ops" | "applied", opIndex?: number) => void;
  fsOps?: { rename?: typeof fsRenameSync; unlink?: typeof fsUnlinkSync };
  retry?: { attempts: number; baseMs: number };
}

const LOCK_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

function isLockError(e: unknown): boolean {
  return e instanceof Error && LOCK_CODES.has((e as NodeJS.ErrnoException).code ?? "");
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function preflightOps(stateDir: string, ops: readonly RestoreOp[]): void {
  for (const op of ops) {
    const needs: Array<[string | null, string]> =
      op.kind === "write"
        ? [
            [op.before, op.path],
            [op.after, op.path],
          ]
        : op.kind === "delete"
          ? [[op.before, op.path]]
          : [
              [op.before, op.from],
              [op.after, op.path],
            ];
    for (const [hash, rel] of needs) {
      if (hash === null) continue;
      try {
        readBlob(stateDir, hash);
      } catch (e) {
        throw new Error(`restore object missing ${hash} for path "${rel}": ${(e as Error).message}`);
      }
    }
  }
}

type LeafState = { kind: "absent" } | { kind: "file"; hash: string } | { kind: "blocked" };

function exactNamePresent(dirAbs: string, base: string): boolean {
  let names: string[];
  try {
    names = readdirSync(dirAbs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw e;
  }
  return names.includes(base);
}

function leafState(rootReal: string, rel: string, caseInsensitive: boolean): LeafState {
  const segs = rel.split("/");
  const base = segs[segs.length - 1] as string;
  if (caseInsensitive) {
    const parent = segs.length === 1 ? rootReal : join(rootReal, ...segs.slice(0, -1));
    if (!exactNamePresent(parent, base)) return { kind: "absent" };
  }
  const abs = join(rootReal, ...segs);
  let st;
  try {
    st = lstatSync(abs);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    throw e;
  }
  if (st.isSymbolicLink() || st.isDirectory() || !st.isFile() || st.nlink > 1) return { kind: "blocked" };
  return { kind: "file", hash: sha256Hex(readFileSync(abs)) };
}

export type OpDiskStatus = "before" | "after" | "neither";

export function opDiskStatus(rootReal: string, op: RestoreOp, caseInsensitive: boolean): OpDiskStatus {
  if (op.kind === "write") {
    const s = leafState(rootReal, op.path, caseInsensitive);
    if (op.before === null) {
      if (s.kind === "absent") return "before";
      if (s.kind === "file" && s.hash === op.after) return "after";
      return "neither";
    }
    if (s.kind === "file" && s.hash === op.before) return "before";
    if (s.kind === "file" && s.hash === op.after) return "after";
    return "neither";
  }
  if (op.kind === "delete") {
    const s = leafState(rootReal, op.path, caseInsensitive);
    if (s.kind === "file" && s.hash === op.before) return "before";
    if (s.kind === "absent") return "after";
    return "neither";
  }
  const from = leafState(rootReal, op.from, caseInsensitive);
  const to = leafState(rootReal, op.path, caseInsensitive);
  if (from.kind === "absent" && to.kind === "file" && to.hash === op.after) return "after";
  if (from.kind === "file" && from.hash === op.before && to.kind === "absent") return "before";
  return "neither";
}

interface ResolvedFs {
  rename: typeof fsRenameSync;
  unlink: typeof fsUnlinkSync;
  attempts: number;
  baseMs: number;
}

function defaultFs(): ResolvedFs {
  return { rename: fsRenameSync, unlink: fsUnlinkSync, attempts: 6, baseMs: 25 };
}

function withRetry(fs: ResolvedFs, fn: () => void): void {
  for (let attempt = 1; attempt <= fs.attempts; attempt++) {
    try {
      fn();
      return;
    } catch (e) {
      if (!isLockError(e) || attempt === fs.attempts) throw e;
      sleepSync(fs.baseMs * 2 ** (attempt - 1));
    }
  }
}

function absFor(rootReal: string, rel: string): string {
  return join(rootReal, ...rel.split("/"));
}

function ensureParents(rootReal: string, rel: string): void {
  const segs = rel.split("/");
  let cur = rootReal;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = join(cur, segs[i] as string);
    let st;
    try {
      st = lstatSync(cur);
    } catch (e) {
      if ((e as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw e;
      mkdirSync(cur);
      st = lstatSync(cur);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`restore parent is not a folder: ${segs.slice(0, i + 1).join("/")}`);
    }
  }
}

function pruneEmptyParents(rootReal: string, fileAbs: string): void {
  let dir = dirname(fileAbs);
  while (dir !== rootReal && containedIn(rootReal, dir)) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    if (names.length > 0) return;
    try {
      rmdirSync(dir);
    } catch {
      return;
    }
    dir = dirname(dir);
  }
}

function retryRenameSync(fs: ResolvedFs): typeof fsRenameSync {
  return (...args: Parameters<typeof fsRenameSync>): ReturnType<typeof fsRenameSync> => {
    withRetry(fs, () => fs.rename(...args));
  };
}

// Windows refuses to replace or delete a read-only file; the restore owns these bytes.
function clearReadOnly(abs: string): void {
  if (process.platform !== "win32") return;
  try {
    const st = lstatSync(abs);
    if (st.isFile() && (st.mode & 0o200) === 0) chmodSync(abs, st.mode | 0o200);
  } catch {}
}

function writeFileRestored(stateDir: string, rootReal: string, rel: string, hash: string, fs: ResolvedFs): void {
  ensureParents(rootReal, rel);
  const data = readBlob(stateDir, hash);
  const target = absFor(rootReal, rel);
  clearReadOnly(target);
  const tmp = join(dirname(target), `.tmp-restore-${randomBytes(6).toString("hex")}`);
  writeTmpThenRename(tmp, target, data, 0o644, { renameSync: retryRenameSync(fs), unlinkSync: fs.unlink });
}

function unlinkRestored(rootReal: string, rel: string, fs: ResolvedFs): void {
  clearReadOnly(absFor(rootReal, rel));
  withRetry(fs, () => fs.unlink(absFor(rootReal, rel)));
}

function doRestoreOp(stateDir: string, rootReal: string, op: RestoreOp, fs: ResolvedFs, caseInsensitive: boolean): void {
  if (op.kind === "write") {
    writeFileRestored(stateDir, rootReal, op.path, op.after, fs);
    return;
  }
  if (op.kind === "delete") {
    unlinkRestored(rootReal, op.path, fs);
    pruneEmptyParents(rootReal, absFor(rootReal, op.path));
    return;
  }
  if (op.before === op.after) {
    withRetry(fs, () => fs.rename(absFor(rootReal, op.from), absFor(rootReal, op.path)));
    return;
  }
  if (caseInsensitive && sameFileName(op)) {
    writeFileRestored(stateDir, rootReal, op.path, op.after, fs);
    return;
  }
  unlinkRestored(rootReal, op.from, fs);
  writeFileRestored(stateDir, rootReal, op.path, op.after, fs);
}

function sameFileName(op: { from: string; path: string }): boolean {
  return op.from.toLowerCase() === op.path.toLowerCase();
}

function conflictPaths(op: RestoreOp): string[] {
  if (op.kind === "rename" && op.from !== op.path) return [op.from, op.path];
  return [op.path];
}

function undoAppliedOp(stateDir: string, rootReal: string, op: RestoreOp, fs: ResolvedFs, caseInsensitive: boolean): void {
  if (op.kind === "write" && op.before === null) {
    try {
      unlinkRestored(rootReal, op.path, fs);
    } catch (e) {
      if ((e as NodeJS.ErrnoException | null)?.code === "ENOENT") return;
      throw e;
    }
    pruneEmptyParents(rootReal, absFor(rootReal, op.path));
    return;
  }
  if (op.kind === "write") {
    writeFileRestored(stateDir, rootReal, op.path, op.before as string, fs);
    return;
  }
  if (op.kind === "delete") {
    writeFileRestored(stateDir, rootReal, op.path, op.before, fs);
    return;
  }
  if (op.before === op.after) {
    withRetry(fs, () => fs.rename(absFor(rootReal, op.path), absFor(rootReal, op.from)));
    return;
  }
  if (caseInsensitive && sameFileName(op)) {
    writeFileRestored(stateDir, rootReal, op.from, op.before, fs);
    return;
  }
  try {
    unlinkRestored(rootReal, op.path, fs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw e;
  }
  writeFileRestored(stateDir, rootReal, op.from, op.before, fs);
}

export function revertRestoreOp(stateDir: string, rootReal: string, op: RestoreOp, caseInsensitive: boolean): void {
  undoAppliedOp(stateDir, rootReal, op, defaultFs(), caseInsensitive);
}

export function applyJournal(stateDir: string, j: RestoreJournal, opts: RestoreApplyOpts = {}): void {
  const fs: ResolvedFs = {
    rename: opts.fsOps?.rename ?? fsRenameSync,
    unlink: opts.fsOps?.unlink ?? fsUnlinkSync,
    attempts: opts.retry?.attempts ?? 6,
    baseMs: opts.retry?.baseMs ?? 25,
  };
  const crashAt = opts.crashAt;
  j.state = "applying";
  writeJournal(stateDir, j);
  crashAt?.("applying");
  const applied: RestoreOp[] = [];
  const reached: RestoreOp[] = [];
  const undoApplied = (): string[] => {
    const changedSince: string[] = [];
    for (let k = applied.length - 1; k >= 0; k--) {
      const done = applied[k] as RestoreOp;
      if (opDiskStatus(j.rootReal, done, j.caseInsensitive) !== "after") {
        changedSince.push(...conflictPaths(done));
        continue;
      }
      undoAppliedOp(stateDir, j.rootReal, done, fs, j.caseInsensitive);
    }
    return changedSince;
  };
  for (let i = 0; i < j.ops.length; i++) {
    const op = j.ops[i] as RestoreOp;
    crashAt?.("before-op", i);
    try {
      if (op.kind === "rename") {
        checkOpPath(j.rootReal, op.from, { stateDir, harnessRoot: opts.harnessRoot });
      }
      checkOpPath(j.rootReal, op.path, { stateDir, harnessRoot: opts.harnessRoot });
    } catch (e) {
      undoApplied();
      throw new RestorePathError(conflictPaths(op), (e as Error).message);
    }
    let status: OpDiskStatus;
    try {
      status = opDiskStatus(j.rootReal, op, j.caseInsensitive);
    } catch (e) {
      undoApplied();
      throw new RestorePathError(conflictPaths(op), (e as Error).message);
    }
    if (status === "after") {
      reached.push(op);
      continue;
    }
    if (status === "neither") {
      const changedSince = undoApplied();
      throw new RestoreConflictError([...conflictPaths(op), ...changedSince]);
    }
    try {
      doRestoreOp(stateDir, j.rootReal, op, fs, j.caseInsensitive);
    } catch (e) {
      try {
        undoApplied();
      } catch (undoErr) {
        throw new Error(`restore undo failed after ${(e as Error).message}: ${(undoErr as Error).message}`, { cause: e });
      }
      if (isLockError(e)) throw new RestoreLockedError(op.path);
      throw e;
    }
    applied.push(op);
    reached.push(op);
  }
  const norm = (p: string): string => (j.caseInsensitive ? p.toLowerCase() : p);
  const nests = (a: string, b: string): boolean => a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  const superseded = (k: number): boolean =>
    reached.slice(k + 1).some((later) => conflictPaths(later).some((p) => conflictPaths(reached[k]!).some((q) => nests(norm(p), norm(q)))));
  const drifted = reached.filter((op, k) => !superseded(k) && opDiskStatus(j.rootReal, op, j.caseInsensitive) !== "after");
  if (drifted.length > 0) {
    const changedSince = undoApplied();
    throw new RestoreConflictError([...new Set([...drifted.flatMap(conflictPaths), ...changedSince])]);
  }
  crashAt?.("after-ops");
  j.state = "applied";
  writeJournal(stateDir, j);
  crashAt?.("applied");
}
