import { randomUUID } from "node:crypto";
import { lstatSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { join, relative, resolve } from "node:path";
import { APP_DIR } from "../app-name.ts";
import { containedIn } from "../../tools/paths.ts";
import type { SnapshotOptions, SnapshotResult } from "./snapshot.ts";
import { closeKeptStatCaches } from "./stat-cache.ts";

export const FULL_SCAN_EVERY = 50;
const MAX_WAIT_MS = 1000;
const MAX_DIRTY = 20000;
const MARKER_PREFIX = `${APP_DIR}-settle-`;

interface RootWatcher {
  rootReal: string;
  baseKey: string;
  fsw: FSWatcher | null;
  dirty: Set<string>;
  full: boolean;
  watchedSnapshots: number;
  waiting: Map<string, () => void>;
}

let enabled = false;
let watchImpl: typeof watch = watch;
const watchers = new Map<string, RootWatcher>();

function keyOf(rootReal: string, stateDir: string): string {
  const k = `${resolve(stateDir)}\u0000${rootReal}`;
  return process.platform === "win32" ? k.toLowerCase() : k;
}

function variantKeyOf(rootReal: string, stateDir: string, variant: string): string {
  return keyOf(rootReal, stateDir) + String.fromCharCode(0) + variant;
}

export function enableWorkspaceWatching(on = true, watchWith: typeof watch = watch): void {
  watchImpl = watchWith;
  enabled = on;
  if (!on) closeWorkspaceWatchers();
}

export function workspaceWatchingEnabled(): boolean {
  return enabled;
}

function releaseWaiters(w: RootWatcher): void {
  const waiters = [...w.waiting.values()];
  w.waiting.clear();
  for (const resolve of waiters) resolve();
}

function markFull(w: RootWatcher): void {
  w.full = true;
  releaseWaiters(w);
}

export function closeWorkspaceWatchers(): void {
  closeKeptStatCaches();
  for (const w of watchers.values()) {
    releaseWaiters(w);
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
    w.dirty.clear();
    markFull(w);
  }
}

function isMarkerName(rel: string): boolean {
  return rel.startsWith(MARKER_PREFIX) && !rel.includes("/") && !rel.includes("\\");
}

export function noteWorkspaceWrite(abs: string): void {
  if (!enabled) return;
  for (const w of watchers.values()) {
    if (containedIn(w.rootReal, abs)) addDirty(w, relative(w.rootReal, abs));
  }
}

function start(rootReal: string, baseKey: string): RootWatcher {
  const w: RootWatcher = { rootReal, baseKey, fsw: null, dirty: new Set(), full: true, watchedSnapshots: 0, waiting: new Map() };
  try {
    w.fsw = watchImpl(rootReal, { recursive: true, persistent: false }, (event, filename) => {
      if (filename === null || filename === undefined || filename === "") {
        markFull(w);
        return;
      }
      const rel = String(filename);
      if (isMarkerName(rel)) {
        const resolve = w.waiting.get(rel);
        if (resolve !== undefined) {
          w.waiting.delete(rel);
          resolve();
        }
        return;
      }
      // Windows reports the scan reading a folder as a folder change; real edits also arrive as file or rename events.
      if (event === "change" && isDir(join(rootReal, rel))) return;
      addDirty(w, rel);
    });
    w.fsw.on("error", () => {
      markFull(w);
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
  const pending = live.filter((w) => !w.full);
  if (pending.length === 0) return;
  // Events arrive in order, so the marker's event proves every earlier change was reported; a quiet period does not.
  const marker = `${MARKER_PREFIX}${randomUUID()}`;
  const markerPath = join(rootReal, marker);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let remaining = pending.length;
  let finish!: () => void;
  const settled = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const release = (): void => {
    remaining--;
    if (remaining > 0) return;
    if (timer !== undefined) clearTimeout(timer);
    finish();
  };
  for (const w of pending) w.waiting.set(marker, release);
  let removed = false;
  const remove = (): void => {
    if (removed) return;
    try {
      rmSync(markerPath, { force: true });
      removed = true;
    } catch {}
  };
  try {
    writeFileSync(markerPath, "", { flag: "wx" });
  } catch {
    for (const w of live) markFull(w);
    return;
  }
  try {
    remove();
    timer = setTimeout(() => {
      for (const w of pending) {
        if (w.waiting.has(marker)) markFull(w);
      }
    }, MAX_WAIT_MS);
    await settled;
  } finally {
    remove();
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
