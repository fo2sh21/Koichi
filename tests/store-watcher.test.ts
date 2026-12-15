import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { enableWorkspaceWatching, FULL_SCAN_EVERY, noteWorkspaceWrite, settleWorkspaceWatcher } from "../src/core/store/watcher.ts";

const dirs: string[] = [];
afterEach(() => enableWorkspaceWatching(false));
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function seed(name: string, folders = 20) {
  const base = mkdtempSync(join(tmpdir(), `lma-watch-${name}-`));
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

describe("workspace watcher", () => {
  test("watched snapshots equal a full scan across edits, adds, deletes and renames, and walk only dirty folders", async () => {
    enableWorkspaceWatching();
    const { root, state } = seed("equal");
    expect(snap(root, state).stats.dirsWalked).toBe(41);
    await new Promise((r) => setTimeout(r, 1100));
    const rounds: Array<() => void> = [
      () => writeFileSync(join(root, "d3", "inner", "f1.txt"), "edited"),
      () => mkdirSync(join(root, "d5", "new", "deep"), { recursive: true }),
      () => writeFileSync(join(root, "d5", "new", "deep", "n.txt"), "new file"),
      () => rmSync(join(root, "d7"), { recursive: true }),
      () => renameSync(join(root, "d9", "inner"), join(root, "d9", "moved")),
      () => {
        writeFileSync(join(root, "top.txt"), "top");
        rmSync(join(root, "d11", "inner", "f0.txt"));
      },
    ];
    for (const change of rounds) {
      change();
      await settleWorkspaceWatcher(root, state);
      const s = snap(root, state);
      expect(s.treeRef).toBe(full(root, state));
      expect(s.stats.dirsWalked).toBeLessThan(10);
    }
  });

  test(`every ${FULL_SCAN_EVERY}th snapshot is a full scan`, async () => {
    enableWorkspaceWatching();
    const { root, state } = seed("every", 3);
    snap(root, state);
    const walked: number[] = [];
    for (let i = 1; i <= FULL_SCAN_EVERY; i++) walked.push(snap(root, state).stats.dirsWalked);
    expect(walked.slice(0, FULL_SCAN_EVERY - 1).every((n) => n === 1)).toBe(true);
    expect(walked[FULL_SCAN_EVERY - 1]).toBe(7);
  });

  test("a folder renamed away, edited and renamed back matches a full scan", async () => {
    enableWorkspaceWatching();
    const { root, state } = seed("back", 4);
    snap(root, state);
    await new Promise((r) => setTimeout(r, 1100));
    renameSync(join(root, "d1"), join(root, "away"));
    await settleWorkspaceWatcher(root, state);
    expect(snap(root, state).treeRef).toBe(full(root, state));
    writeFileSync(join(root, "away", "inner", "f2.txt"), "changed while away");
    renameSync(join(root, "away"), join(root, "d1"));
    await settleWorkspaceWatcher(root, state);
    expect(snap(root, state).treeRef).toBe(full(root, state));
  });

  test("a noted write is seen by an immediate watched snapshot", async () => {
    enableWorkspaceWatching();
    const { root, state } = seed("noted", 3);
    snap(root, state);
    await new Promise((r) => setTimeout(r, 1100));
    await settleWorkspaceWatcher(root, state);
    const abs = join(root, "d2", "inner", "f4.txt");
    writeFileSync(abs, "model wrote this");
    noteWorkspaceWrite(abs);
    expect(snap(root, state).treeRef).toBe(full(root, state));
  });

  test("an unwatched snapshot right after an edit sees it while watching is on", async () => {
    enableWorkspaceWatching();
    const { root, state } = seed("restore", 3);
    snap(root, state);
    await new Promise((r) => setTimeout(r, 1100));
    writeFileSync(join(root, "d0", "inner", "f0.txt"), "user edit");
    const s = snapshotWorkspace({ rootReal: root, stateDir: state });
    expect(s.stats.dirsWalked).toBe(7);
    expect(s.treeRef).toBe(full(root, state));
  });

  test("a missed change is caught by the periodic full scan and flagged", () => {
    enableWorkspaceWatching();
    const { root, state } = seed("mismatch", 3);
    snap(root, state);
    for (let i = 1; i < FULL_SCAN_EVERY; i++) snap(root, state);
    writeFileSync(join(root, "d1", "inner", "f3.txt"), "a longer unnoticed edit");
    const s = snap(root, state);
    expect(s.watchMismatch).toBe(true);
    expect(s.treeRef).toBe(full(root, state));
  });

  test("POST_EXEC checkpoints use the watcher and match a full scan", async () => {
    enableWorkspaceWatching();
    const { root, state } = seed("ckpt", 4);
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "POST_EXEC", projectRoot: root, stateDir: state });
      await new Promise((r) => setTimeout(r, 1100));
      writeFileSync(join(root, "d2", "inner", "f1.txt"), "after exec");
      await settleWorkspaceWatcher(root, state);
      createCheckpoint(db, "r1", { registry: defaultRegistry(), label: "POST_EXEC", projectRoot: root, stateDir: state });
      const rows = db.query("SELECT tree_ref FROM checkpoints WHERE run_id = 'r1' ORDER BY id").all() as { tree_ref: string }[];
      expect(rows[1]!.tree_ref).toBe(full(root, state));
      expect(snap(root, state).stats.dirsWalked).toBe(1);
    } finally {
      db.close();
    }
  });

  test("without watching enabled every snapshot is a full scan", () => {
    const { root, state } = seed("off", 3);
    snap(root, state);
    expect(snap(root, state).stats.dirsWalked).toBe(7);
  });
});
