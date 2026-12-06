import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { readObject } from "../src/core/store/packs.ts";
import { parseTree, type TreeEntry } from "../src/core/store/tree.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function seed(name: string): { base: string; root: string; state: string } {
  const base = mkdtempSync(join(tmpdir(), `lma-rt4-prefetch-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(root, "sub"));
  mkdirSync(state);
  writeFileSync(join(root, "keep.txt"), "keep-bytes");
  writeFileSync(join(root, "sub", "victim.txt"), "victim-bytes");
  return { base, root: realpathSync(root), state };
}

function entries(state: string, hash: string): TreeEntry[] {
  return parseTree(readObject(state, hash).data);
}

function scanWith(root: string, state: string, change: () => void): { tree: string; rescan: string } {
  const s = snapshotWorkspace({ rootReal: root, stateDir: state, noCache: true, onPrefetched: change });
  return { tree: s.treeRef, rescan: snapshotWorkspace({ rootReal: root, stateDir: state, noCache: true }).treeRef };
}

describe("changes between prefetch and walk", () => {
  test("a renamed file is in the tree under its new name", () => {
    const { root, state } = seed("rename");
    const r = scanWith(root, state, () => renameSync(join(root, "sub", "victim.txt"), join(root, "sub", "renamed.txt")));
    expect(r.tree).toBe(r.rescan);
    const sub = entries(state, r.tree).find((e) => e.name === "sub")!;
    expect(entries(state, sub.hash!).map((e) => e.name)).toEqual(["renamed.txt"]);
  });

  test("a file replaced by a folder is a tree entry", () => {
    const { root, state } = seed("file-to-dir");
    const r = scanWith(root, state, () => {
      rmSync(join(root, "keep.txt"));
      mkdirSync(join(root, "keep.txt"));
      writeFileSync(join(root, "keep.txt", "inner.txt"), "inner");
    });
    expect(r.tree).toBe(r.rescan);
    expect(entries(state, r.tree).find((e) => e.name === "keep.txt")!.kind).toBe("t");
  });

  test("a .gitignore written after the prefetch applies to the walk", () => {
    const { root, state } = seed("gitignore");
    const r = scanWith(root, state, () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      writeFileSync(join(root, ".gitignore"), "keep.txt\n");
    });
    expect(r.tree).toBe(r.rescan);
    expect(entries(state, r.tree).find((e) => e.name === "keep.txt")!.kind).toBe("x");
  });

  test("a folder swapped for a junction is not walked", () => {
    const { base, root, state } = seed("junction");
    const outside = join(base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "victim.txt"), "outside-bytes");
    let linked = false;
    const r = scanWith(root, state, () => {
      rmSync(join(root, "sub"), { recursive: true });
      try {
        symlinkSync(outside, join(root, "sub"), "junction");
        linked = true;
      } catch {}
    });
    if (!linked) return;
    expect(r.tree).toBe(r.rescan);
    expect(entries(state, r.tree).some((e) => e.name === "sub")).toBe(false);
  });
});
