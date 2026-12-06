import { afterAll, describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prefetchTree } from "../src/core/store/prefetch.ts";
import { snapshotScope } from "../src/core/store/scope.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { lstatMany } from "../src/core/store/stat-batch.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function seed(name: string): { root: string; state: string } {
  const base = mkdtempSync(join(tmpdir(), `lma-prefetch-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  mkdirSync(state);
  for (let d = 0; d < 10; d++) {
    mkdirSync(join(root, `d${d}`, "inner"), { recursive: true });
    for (let f = 0; f < 10; f++) writeFileSync(join(root, `d${d}`, "inner", `f${f}.txt`), "x".repeat(d * 10 + f));
  }
  return { root: realpathSync(root), state };
}

describe("batched lstat and prefetch", () => {
  test("lstatMany matches lstatSync and marks missing paths", () => {
    const { root } = seed("many");
    const paths: string[] = [join(root, "d0"), join(root, "missing.txt")];
    for (let d = 0; d < 10; d++) for (let f = 0; f < 10; f++) paths.push(join(root, `d${d}`, "inner", `f${f}.txt`));
    const rows = lstatMany(paths);
    expect(rows).not.toBeNull();
    expect(rows![1]).toBeNull();
    expect(rows![0]!.isDirectory()).toBe(true);
    for (let i = 2; i < paths.length; i++) {
      const want = lstatSync(paths[i]!);
      const got = rows![i]!;
      expect([got.isFile(), got.size, got.mtimeMs, got.ctimeMs, got.ino, got.nlink]).toEqual([
        true,
        want.size,
        want.mtimeMs,
        want.ctimeMs,
        want.ino,
        want.nlink,
      ]);
    }
    expect(lstatMany(paths.slice(0, 10))).toBeNull();
  });

  test("a file deleted after the prefetch is left out, not reported unreadable", () => {
    const { root, state } = seed("gone");
    const gone = join(root, "d4", "inner", "f2.txt");
    const s = snapshotWorkspace({ rootReal: root, stateDir: state, noCache: true, onPrefetched: () => rmSync(gone) });
    expect(s.unreadablePaths).toEqual([]);
    expect(s.stats.unreadable).toBe(0);
    expect(s.stats.files).toBe(99);
    expect(s.treeRef).toBe(snapshotWorkspace({ rootReal: root, stateDir: state, noCache: true }).treeRef);
  });

  test("prefetch lists every walked folder, skips ignored folders and links", () => {
    const { root, state } = seed("tree");
    mkdirSync(join(root, ".git"));
    writeFileSync(join(root, ".gitignore"), "d9/\n");
    mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
    let linked = false;
    try {
      symlinkSync(join(root, "d0"), join(root, "loop"), "junction");
      linked = true;
    } catch {}
    const pre = prefetchTree(root, snapshotScope(root, state, undefined));
    expect(pre.dirents.has(join(root, "d0", "inner"))).toBe(true);
    expect(pre.dirents.has(join(root, "d9"))).toBe(false);
    expect(pre.dirents.has(join(root, "node_modules"))).toBe(false);
    if (linked) {
      expect(pre.stats.get(join(root, "loop"))!.isSymbolicLink()).toBe(true);
      expect(pre.dirents.has(join(root, "loop"))).toBe(false);
    }
    const inner = join(root, "d3", "inner");
    expect(pre.dirents.get(inner)!.map((e) => e.name).sort()).toEqual(readdirSync(inner).sort());
    expect(pre.stats.get(join(inner, "f4.txt"))!.size).toBe(34);
  });
});
