import { describe, test, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { hasObject, rebuildPackIndex } from "../src/core/store/packs.ts";
import { parseTree } from "../src/core/store/tree.ts";
import { readObject } from "../src/core/store/packs.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
}

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (abs: string, rel: string): void => {
    let ents;
    try {
      ents = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const a = join(abs, e.name);
      const r = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) walk(a, r);
      else if (e.isFile()) out.push(r);
    }
  };
  walk(root, "");
  return out.sort();
}

function seed(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

describe("store snapshot watched", () => {
  test("watched equals full across 3 rounds of 20 random changes", () => {
    const root = tempDir("lma-snap-w-");
    const state = tempDir("lma-snap-w-state-");
    const fullStates: string[] = [];
    try {
      for (const d of ["a", "b", join("a", "sub")]) mkdirSync(join(root, d), { recursive: true });
      for (let i = 0; i < 12; i++) {
        writeFileSync(join(root, `a/f${i}.txt`), `seed-${i}`, "utf8");
        writeFileSync(join(root, `b/g${i}.txt`), `seed-${i}`, "utf8");
      }
      snapshotWorkspace({ rootReal: root, stateDir: state });
      const rnd = seed(0xC0FFEE);
      for (let round = 0; round < 3; round++) {
        const touched = new Set<string>();
        for (let k = 0; k < 20; k++) {
          const r = rnd();
          const files = listFiles(root);
          if (r < 0.5 && files.length > 0) {
            const target = files[Math.floor(rnd() * files.length)];
            writeFileSync(join(root, target), `r${round}k${k}-${rnd()}`, "utf8");
            touched.add(target);
          } else if (r < 0.75 && files.length > 0) {
            const target = files[Math.floor(rnd() * files.length)];
            rmSync(join(root, target), { force: true });
            touched.add(target);
          } else {
            const dir = rnd() < 0.5 ? "a" : "b";
            const name = `new-r${round}-${k}.txt`;
            const rel = `${dir}/${name}`;
            writeFileSync(join(root, rel), `created-${round}-${k}`, "utf8");
            touched.add(rel);
          }
        }
        try {
          statSync(join(root, "a"));
        } catch {
          mkdirSync(join(root, "a"), { recursive: true });
        }
        const watched = snapshotWorkspace({ rootReal: root, stateDir: state, dirty: touched });
        const freshState = tempDir("lma-snap-w-full-");
        fullStates.push(freshState);
        const full = snapshotWorkspace({ rootReal: root, stateDir: freshState });
        expect(watched.treeRef).toBe(full.treeRef);
      }
    } finally {
      cleanup(root, state, ...fullStates);
    }
  });

  test("a .gitignore edit forces a full scan in watched mode", () => {
    const root = tempDir("lma-snap-gi-");
    const state = tempDir("lma-snap-gi-state-");
    const fresh = tempDir("lma-snap-gi-fresh-");
    try {
      mkdirSync(join(root, ".git"));
      mkdirSync(join(root, "deep", "er"), { recursive: true });
      writeFileSync(join(root, "deep", "er", "x.log"), "log", "utf8");
      writeFileSync(join(root, "keep.txt"), "k", "utf8");
      snapshotWorkspace({ rootReal: root, stateDir: state });
      writeFileSync(join(root, ".gitignore"), "*.log\n", "utf8");
      const watched = snapshotWorkspace({ rootReal: root, stateDir: state, dirty: new Set([".gitignore"]) });
      const full = snapshotWorkspace({ rootReal: root, stateDir: fresh });
      expect(watched.treeRef).toBe(full.treeRef);
    } finally {
      cleanup(root, state, fresh);
    }
  });

  test("cached hashes whose objects are gone are rewritten", () => {
    const root = tempDir("lma-snap-gone-");
    const state = tempDir("lma-snap-gone-state-");
    try {
      mkdirSync(join(root, "d"));
      writeFileSync(join(root, "d", "a.txt"), "alpha", "utf8");
      const first = snapshotWorkspace({ rootReal: root, stateDir: state });
      const packs = join(state, "objects", "packs");
      for (const f of readdirSync(packs)) rmSync(join(packs, f));
      rebuildPackIndex(state);
      expect(hasObject(state, first.treeRef)).toBe(false);
      const again = snapshotWorkspace({ rootReal: root, stateDir: state, dirty: new Set(["d/a.txt"]) });
      expect(again.treeRef).toBe(first.treeRef);
      const walk = (hash: string): void => {
        for (const e of parseTree(readObject(state, hash).data)) {
          if (e.kind === "t") walk(e.hash!);
          if (e.kind === "f") expect(hasObject(state, e.hash!)).toBe(true);
        }
      };
      walk(again.treeRef);
    } finally {
      cleanup(root, state);
    }
  });
});
