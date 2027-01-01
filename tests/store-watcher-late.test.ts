import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { enableWorkspaceWatching, settleWorkspaceWatcher } from "../src/core/store/watcher.ts";

const dirs: string[] = [];
afterEach(() => enableWorkspaceWatching(false));
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function seed(name: string, folders = 20) {
  const base = mkdtempSync(join(tmpdir(), `lma-watch-late-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  mkdirSync(state);
  for (let d = 0; d < folders; d++) {
    mkdirSync(join(root, `d${d}`, "inner"), { recursive: true });
    for (let f = 0; f < 5; f++) writeFileSync(join(root, `d${d}`, "inner", `f${f}.txt`), `d${d} f${f}`);
  }
  return { root: realpathSync(root), state };
}

const snap = (root: string, state: string) => snapshotWorkspace({ rootReal: root, stateDir: state, watched: true });
const full = (root: string, state: string) => snapshotWorkspace({ rootReal: root, stateDir: state, noCache: true }).treeRef;

function delayedWatch(ms: number, drop = false): typeof watch {
  return ((path: string, options: Record<string, unknown>, listener: (event: string, filename: string | null) => void) => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const fsw = watch(path, options as { recursive?: boolean; persistent?: boolean }, (event, filename) => {
      const t = setTimeout(() => {
        timers.delete(t);
        listener(event, drop ? null : filename === undefined ? null : String(filename));
      }, ms);
      timers.add(t);
    });
    const close = fsw.close.bind(fsw);
    fsw.close = () => {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      return close();
    };
    return fsw;
  }) as unknown as typeof watch;
}

describe("workspace watcher settle barrier", () => {
  test("events delivered 200 ms late are seen by settle", async () => {
    enableWorkspaceWatching(true, delayedWatch(200));
    const { root, state } = seed("late");
    snap(root, state);
    writeFileSync(join(root, "d3", "inner", "f1.txt"), "edited late");
    await settleWorkspaceWatcher(root, state);
    const s = snap(root, state);
    expect(s.treeRef).toBe(full(root, state));
    expect(s.stats.dirsWalked).toBeLessThan(10);
  });

  test("events later than the deadline leave the next snapshot a full scan", async () => {
    enableWorkspaceWatching(true, delayedWatch(3000));
    const { root, state } = seed("deadline", 5);
    snap(root, state);
    writeFileSync(join(root, "d1", "inner", "f1.txt"), "edited after deadline");
    const started = Date.now();
    await settleWorkspaceWatcher(root, state);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(snap(root, state).treeRef).toBe(full(root, state));
  });

  test("overflow reports end the wait quickly with a full scan", async () => {
    enableWorkspaceWatching(true, delayedWatch(10, true));
    const { root, state } = seed("overflow", 5);
    snap(root, state);
    writeFileSync(join(root, "d1", "inner", "f1.txt"), "edited overflow");
    const started = Date.now();
    await settleWorkspaceWatcher(root, state);
    expect(Date.now() - started).toBeLessThan(900);
    expect(snap(root, state).treeRef).toBe(full(root, state));
  });

  test("settle with nothing changed leaves no marker and the next snapshot walks only the root", async () => {
    enableWorkspaceWatching();
    const { root, state } = seed("clean", 5);
    snap(root, state);
    await settleWorkspaceWatcher(root, state);
    expect(readdirSync(root).filter((n) => n.startsWith(".koichi-settle-"))).toEqual([]);
    expect(snap(root, state).stats.dirsWalked).toBe(1);
  });

  test("one settle wakes two watchers on the same root", async () => {
    enableWorkspaceWatching(true, delayedWatch(200));
    const { root, state } = seed("two-watchers");
    const harnessRoot = join(root, "d0");
    const snapAlt = () => snapshotWorkspace({ rootReal: root, stateDir: state, harnessRoot, watched: true });
    const fullAlt = () => snapshotWorkspace({ rootReal: root, stateDir: state, harnessRoot, noCache: true }).treeRef;
    snap(root, state);
    snapAlt();
    writeFileSync(join(root, "d5", "inner", "f1.txt"), "edited for both");
    await settleWorkspaceWatcher(root, state);
    expect(snap(root, state).treeRef).toBe(full(root, state));
    expect(snapAlt().treeRef).toBe(fullAlt());
  });
});
