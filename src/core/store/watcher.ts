import { lstatSync, watch, type FSWatcher } from "node:fs";
import { join, relative, resolve } from "node:path";
import { containedIn } from "../../tools/paths.ts";
import type { SnapshotOptions, SnapshotResult } from "./snapshot.ts";
import { closeKeptStatCaches } from "./stat-cache.ts";

export const FULL_SCAN_EVERY = 50;
const QUIET_MS = 50;
const MAX_WAIT_MS = 1000;
const MAX_DIRTY = 20000;

interface RootWatcher {
  rootReal: string;
  baseKey: string;
  fsw: FSWatcher | null;
  dirty: Set<string>;
  full: boolean;
  watchedSnapshots: number;
  lastEventMs: number;
}

let enabled = false;
const watchers = new Map<string, RootWatcher>();

function keyOf(rootReal: string, stateDir: string): string {
  const k = `${resolve(stateDir)}\u0000${rootReal}`;
  return process.platform === "win32" ? k.toLowerCase() : k;
}

function variantKeyOf(rootReal: string, stateDir: string, variant: string): string {
  return keyOf(rootReal, stateDir) + String.fromCharCode(0) + variant;
}

export function enableWorkspaceWatching(on = true): void {
  enabled = on;
  if (!on) closeWorkspaceWatchers();
}

export function workspaceWatchingEnabled(): boolean {
  return enabled;
}

export function closeWorkspaceWatchers(): void {
  closeKeptStatCaches();
  for (const w of watchers.values()) {
    try {
      w.fsw?.close();
    } catch {}
  }
  watchers.clear();
}

function isDir(abs: string): boolean {
  try {
    return lstatSync(abs).isDirectory();
  } catch {
    return false;
  }
}

function addDirty(w: RootWatcher, rel: string): void {
  if (w.full) return;
  w.dirty.add(rel);
  if (w.dirty.size > MAX_DIRTY) {
    w.full = true;
    w.dirty.clear();
  }
}

export function noteWorkspaceWrite(abs: string): void {
  if (!enabled) return;
  for (const w of watchers.values()) {
    if (containedIn(w.rootReal, abs)) addDirty(w, relative(w.rootReal, abs));
  }
}

function start(rootReal: string, baseKey: string): RootWatcher {
  const w: RootWatcher = { rootReal, baseKey, fsw: null, dirty: new Set(), full: true, watchedSnapshots: 0, lastEventMs: 0 };
  try {
    w.fsw = watch(rootReal, { recursive: true, persistent: false }, (event, filename) => {
      if (filename === null || filename === undefined || filename === "") {
        w.lastEventMs = Date.now();
        w.full = true;
        return;
      }
      const rel = String(filename);
      // Windows reports the scan reading a folder as a folder change; real edits also arrive as file or rename events.
      if (event === "change" && isDir(join(rootReal, rel))) return;
      w.lastEventMs = Date.now();
      addDirty(w, rel);
    });
    w.fsw.on("error", () => {
      w.full = true;
      try {
        w.fsw?.close();
      } catch {}
      w.fsw = null;
    });
  } catch {
    w.fsw = null;
  }
  return w;
}

export interface DirtyTake {
  dirty: ReadonlySet<string> | undefined;
  check: boolean;
  giveBack(): void;
}

export function takeWorkspaceDirty(rootReal: string, stateDir: string, variant = ""): DirtyTake {
  const none: DirtyTake = { dirty: undefined, check: false, giveBack() {} };
  if (!enabled) return none;
  const key = variantKeyOf(rootReal, stateDir, variant);
  let w = watchers.get(key);
  if (w === undefined || w.fsw === null) {
    w = start(rootReal, keyOf(rootReal, stateDir));
    if (w.fsw === null) return none;
    watchers.set(key, w);
  }
  const taken = w.dirty;
  const wasFull = w.full;
  const check = !wasFull && w.watchedSnapshots >= FULL_SCAN_EVERY - 1;
  w.dirty = new Set();
  w.full = false;
  w.watchedSnapshots = wasFull || check ? 0 : w.watchedSnapshots + 1;
  const owner = w;
  return {
    dirty: wasFull ? undefined : taken,
    check,
    giveBack() {
      if (wasFull) owner.full = true;
      for (const p of taken) owner.dirty.add(p);
    },
  };
}

export async function settleWorkspaceWatcher(rootReal: string | null, stateDir: string): Promise<void> {
  if (!enabled || rootReal === null) return;
  const base = keyOf(rootReal, stateDir);
  const live = [...watchers.values()].filter((w) => w.baseKey === base && w.fsw !== null);
  if (live.length === 0) return;
  const deadline = Date.now() + MAX_WAIT_MS;
  await new Promise((r) => setTimeout(r, QUIET_MS));
  while (live.some((w) => Date.now() - w.lastEventMs < QUIET_MS)) {
    if (Date.now() >= deadline) {
      for (const w of live) w.full = true;
      return;
    }
    await new Promise((r) => setTimeout(r, QUIET_MS));
  }
}

export function watchedSnapshot(opts: SnapshotOptions, inner: (o: SnapshotOptions) => SnapshotResult): SnapshotResult {
  const take = takeWorkspaceDirty(opts.rootReal, opts.stateDir, opts.harnessRoot ?? "");
  let res: SnapshotResult;
  try {
    if (take.dirty === undefined) {
      res = inner(opts);
    } else {
      res = inner({ ...opts, dirty: take.dirty });
      if (take.check) {
        const full = inner(opts);
        res = full.treeRef === res.treeRef ? full : { ...inner({ ...opts, noCache: true }), watchMismatch: true };
      }
    }
  } catch (e) {
    take.giveBack();
    throw e;
  }
  if (res.stats.unreadable > 0) take.giveBack();
  return res;
}
