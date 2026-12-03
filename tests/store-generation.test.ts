import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/core/state-dir.ts";
import {
  bumpStoreGeneration,
  hasObject,
  readObject,
  refreshPackIndexIfStale,
  writePack,
} from "../src/core/store/packs.ts";
import { listTreeFiles } from "../src/core/store/diff.ts";
import { readBlob } from "../src/core/state-dir.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";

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

function packFiles(dir: string): string[] {
  return readdirSync(join(dir, "objects", "packs")).filter((f) => f.endsWith(".pack"));
}

describe("store generation", () => {
  test("deleting a pack and bumping the generation drops the object from the index", () => {
    const dir = tempDir("lma-store-gen-");
    try {
      const data = Buffer.from("generation test blob", "utf8");
      const hash = sha256Hex(data);
      writePack(dir, "blob", [{ hash, kind: "blob", data }]);
      expect(readObject(dir, hash).data).toEqual(data);
      for (const f of packFiles(dir)) unlinkSync(join(dir, "objects", "packs", f));
      expect(bumpStoreGeneration(dir)).toBe(1);
      refreshPackIndexIfStale(dir);
      expect(hasObject(dir, hash)).toBe(false);
      expect(() => readObject(dir, hash)).toThrow(/not found/);
    } finally {
      cleanup(dir);
    }
  });

  test("refresh on a fresh state dir creates nothing on disk", () => {
    const dir = tempDir("lma-store-genfresh-");
    try {
      refreshPackIndexIfStale(dir);
      expect(readdirSync(dir)).toHaveLength(0);
      expect(existsSync(join(dir, "objects"))).toBe(false);
    } finally {
      cleanup(dir);
    }
  });

  test("a snapshot after another GC rewrites the missing blobs and reads back fully", () => {
    const root = tempDir("lma-store-genroot-");
    const state = tempDir("lma-store-genstate-");
    try {
      mkdirSync(join(root, "sub"), { recursive: true });
      writeFileSync(join(root, "a.txt"), "alpha", "utf8");
      writeFileSync(join(root, "sub", "b.txt"), "beta", "utf8");
      const first = snapshotWorkspace({ rootReal: root, stateDir: state });
      for (const f of packFiles(state)) unlinkSync(join(state, "objects", "packs", f));
      bumpStoreGeneration(state);
      const second = snapshotWorkspace({ rootReal: root, stateDir: state });
      expect(second.treeRef).toBe(first.treeRef);
      const files = listTreeFiles(state, second.treeRef);
      expect(files.map((f) => f.rel).sort()).toEqual(["a.txt", "sub/b.txt"]);
      for (const f of files) {
        expect(readBlob(state, f.hash)).toEqual(readFileSync(join(root, ...f.rel.split("/"))));
      }
    } finally {
      cleanup(root, state);
    }
  });
});
