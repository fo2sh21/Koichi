import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { enableWorkspaceWatching, settleWorkspaceWatcher } from "../src/core/store/watcher.ts";

const dirs: string[] = [];
afterEach(() => enableWorkspaceWatching(false));
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function seed(name: string, withGit: boolean) {
  const base = mkdtempSync(join(tmpdir(), `lma-rt4-gitflip-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  mkdirSync(state);
  mkdirSync(join(root, "d1", "inner"), { recursive: true });
  writeFileSync(join(root, "d1", "inner", "f.log"), "log bytes");
  writeFileSync(join(root, "d1", "inner", "f.txt"), "txt bytes");
  writeFileSync(join(root, ".gitignore"), "*.log\n");
  if (withGit) mkdirSync(join(root, ".git"));
  return { root: realpathSync(root), state };
}

const snap = (root: string, state: string) => snapshotWorkspace({ rootReal: root, stateDir: state, watched: true });
const full = (root: string, state: string) => snapshotWorkspace({ rootReal: root, stateDir: state, noCache: true }).treeRef;

describe("watched snapshots when .git appears or disappears", () => {
  test("creating .git makes *.log ignored everywhere", async () => {
    enableWorkspaceWatching();
    const { root, state } = seed("init", false);
    snap(root, state);
    await new Promise((r) => setTimeout(r, 1100));
    mkdirSync(join(root, ".git"));
    await settleWorkspaceWatcher(root, state);
    const s = snap(root, state);
    const f = full(root, state);
    expect(s.treeRef).toBe(f);
  });

  test("removing .git un-ignores *.log everywhere", async () => {
    enableWorkspaceWatching();
    const { root, state } = seed("rmgit", true);
    snap(root, state);
    await new Promise((r) => setTimeout(r, 1100));
    rmSync(join(root, ".git"), { recursive: true, force: true });
    await settleWorkspaceWatcher(root, state);
    const s = snap(root, state);
    const f = full(root, state);
    expect(s.treeRef).toBe(f);
  });
});
