import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/core/state-dir.ts";
import { rebuildPackIndex, writePack } from "../src/core/store/packs.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { encodeTree } from "../src/core/store/tree.ts";
import { planRestore } from "../src/core/store/restore-plan.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch2(name: string): { rootA: string; rootB: string; state: string } {
  const base = mkdtempSync(join(tmpdir(), `lma-restoreplan-${name}-`));
  dirs.push(base);
  const rootA = join(base, "a");
  const rootB = join(base, "b");
  const state = join(base, "state");
  mkdirSync(rootA, { recursive: true });
  mkdirSync(rootB, { recursive: true });
  mkdirSync(state, { recursive: true });
  return { rootA, rootB, state };
}

function snap(root: string, state: string): string {
  return snapshotWorkspace({ rootReal: root, stateDir: state }).treeRef;
}

function packDir(state: string): string {
  return join(state, "objects", "packs");
}

function packFiles(state: string): string[] {
  return readdirSync(packDir(state)).sort();
}

function writeTree(state: string, lines: Parameters<typeof encodeTree>[0]): string {
  const data = encodeTree(lines);
  const hash = sha256Hex(data);
  writePack(state, "tree", [{ hash, kind: "tree", data }]);
  return hash;
}

function writeBlob(state: string, content: string): string {
  const data = Buffer.from(content, "utf8");
  const hash = sha256Hex(data);
  writePack(state, "blob", [{ hash, kind: "blob", data }]);
  return hash;
}

const SECRET_VALUE = ["sk", "abcdefgh1234567890"].join("-");

describe("store restore plan", () => {
  test("changed added deleted and nested files", () => {
    const { rootA, rootB, state } = scratch2("basic");
    writeFileSync(join(rootA, "keep.txt"), "keep");
    writeFileSync(join(rootA, "change.txt"), "before");
    writeFileSync(join(rootA, "gone.txt"), "gone");
    mkdirSync(join(rootA, "sub"), { recursive: true });
    writeFileSync(join(rootA, "sub", "inner.txt"), "inner");
    writeFileSync(join(rootB, "keep.txt"), "keep");
    writeFileSync(join(rootB, "change.txt"), "after!");
    writeFileSync(join(rootB, "new.txt"), "new");
    mkdirSync(join(rootB, "sub"), { recursive: true });
    writeFileSync(join(rootB, "sub", "inner.txt"), "inner");
    writeFileSync(join(rootB, "sub", "extra.txt"), "extra");
    const plan = planRestore(state, snap(rootA, state), snap(rootB, state), { caseInsensitive: false });
    expect(plan.notRestored).toEqual([]);
    expect(plan.ops).toEqual([
      { kind: "delete", path: "gone.txt", before: sha256Hex("gone") },
      { kind: "write", path: "change.txt", before: sha256Hex("before"), after: sha256Hex("after!") },
      { kind: "write", path: "new.txt", before: null, after: sha256Hex("new") },
      { kind: "write", path: "sub/extra.txt", before: null, after: sha256Hex("extra") },
    ]);
  });

  test("folder replaced by a file and back", () => {
    const { rootA, rootB, state } = scratch2("swap");
    mkdirSync(join(rootA, "node"), { recursive: true });
    writeFileSync(join(rootA, "node", "inner.txt"), "inner");
    writeFileSync(join(rootB, "node"), "flat");
    const nowTree = snap(rootA, state);
    const targetTree = snap(rootB, state);
    expect(planRestore(state, nowTree, targetTree, { caseInsensitive: false })).toEqual({
      ops: [
        { kind: "delete", path: "node/inner.txt", before: sha256Hex("inner") },
        { kind: "write", path: "node", before: null, after: sha256Hex("flat") },
      ],
      notRestored: [],
    });
    expect(planRestore(state, targetTree, nowTree, { caseInsensitive: false })).toEqual({
      ops: [
        { kind: "delete", path: "node", before: sha256Hex("flat") },
        { kind: "write", path: "node/inner.txt", before: null, after: sha256Hex("inner") },
      ],
      notRestored: [],
    });
  });

  test("a file that is secret on one side is left alone", () => {
    const { rootA, rootB, state } = scratch2("secret");
    writeFileSync(join(rootA, "sec.txt"), `deploy token ${SECRET_VALUE} end`);
    writeFileSync(join(rootA, "plain.txt"), "plain");
    writeFileSync(join(rootB, "sec.txt"), "now just plain text");
    writeFileSync(join(rootB, "plain.txt"), "plain");
    const plan = planRestore(state, snap(rootA, state), snap(rootB, state), { caseInsensitive: false });
    expect(plan.ops).toEqual([]);
    expect(plan.notRestored).toEqual(["sec.txt"]);
  });

  test("a file ignored on one side is left alone", () => {
    const { rootA, rootB, state } = scratch2("ignored");
    writeFileSync(join(rootA, "u.txt"), "hello");
    mkdirSync(join(rootB, ".git"), { recursive: true });
    writeFileSync(join(rootB, ".gitignore"), "u.txt\n");
    writeFileSync(join(rootB, "u.txt"), "hello");
    const plan = planRestore(state, snap(rootA, state), snap(rootB, state), { caseInsensitive: false });
    expect(plan.ops).toEqual([
      { kind: "write", path: ".gitignore", before: null, after: sha256Hex("u.txt\n") },
    ]);
    expect(plan.notRestored).toEqual(["u.txt"]);
  });

  test("a folder that is ignored in the target deletes nothing under it", () => {
    const { rootA, rootB, state } = scratch2("igndir");
    writeFileSync(join(rootA, "top.txt"), "top");
    mkdirSync(join(rootA, "sub"), { recursive: true });
    writeFileSync(join(rootA, "sub", "inner.txt"), "inner");
    writeFileSync(join(rootB, "top.txt"), "top");
    mkdirSync(join(rootB, ".git"), { recursive: true });
    writeFileSync(join(rootB, ".gitignore"), "sub/\n");
    mkdirSync(join(rootB, "sub"), { recursive: true });
    writeFileSync(join(rootB, "sub", "inner.txt"), "inner");
    const plan = planRestore(state, snap(rootA, state), snap(rootB, state), { caseInsensitive: false });
    expect(plan.ops).toEqual([
      { kind: "write", path: ".gitignore", before: null, after: sha256Hex("sub/\n") },
    ]);
    expect(plan.notRestored).toEqual(["sub"]);
  });

  test("equal subtrees are not read", () => {
    const base = mkdtempSync(join(tmpdir(), "lma-restoreplan-skip-"));
    dirs.push(base);
    const state = join(base, "state");
    mkdirSync(state, { recursive: true });
    const inner = writeBlob(state, "inner");
    const top0 = writeBlob(state, "v0");
    const top1 = writeBlob(state, "v1");
    const beforePacks = packFiles(state);
    const sub = writeTree(state, [{ kind: "f", name: "inner.txt", hash: inner, size: 5 }]);
    const subPack = packFiles(state).find((f) => !beforePacks.includes(f))!;
    const rootA = writeTree(state, [
      { kind: "f", name: "top.txt", hash: top0, size: 2 },
      { kind: "t", name: "sub", hash: sub, size: null },
    ]);
    const rootB = writeTree(state, [
      { kind: "f", name: "top.txt", hash: top1, size: 2 },
      { kind: "t", name: "sub", hash: sub, size: null },
    ]);
    rmSync(join(packDir(state), subPack));
    rebuildPackIndex(state);
    expect(planRestore(state, rootA, rootB, { caseInsensitive: false })).toEqual({
      ops: [{ kind: "write", path: "top.txt", before: top0, after: top1 }],
      notRestored: [],
    });
    const sub2 = writeTree(state, [{ kind: "f", name: "inner.txt", hash: top1, size: 2 }]);
    const rootC = writeTree(state, [
      { kind: "f", name: "top.txt", hash: top1, size: 2 },
      { kind: "t", name: "sub", hash: sub2, size: null },
    ]);
    expect(() => planRestore(state, rootA, rootC, { caseInsensitive: false })).toThrow(/object not found/);
  });

  test("deletes run deepest first and writes shallowest first", () => {
    const { rootA, rootB, state } = scratch2("order");
    writeFileSync(join(rootA, "del.txt"), "d");
    mkdirSync(join(rootA, "sub"), { recursive: true });
    writeFileSync(join(rootA, "sub", "deep.txt"), "deep");
    writeFileSync(join(rootB, "new.txt"), "n");
    mkdirSync(join(rootB, "sub"), { recursive: true });
    writeFileSync(join(rootB, "sub", "n2.txt"), "x");
    const plan = planRestore(state, snap(rootA, state), snap(rootB, state), { caseInsensitive: false });
    expect(plan.ops.map((o) => o.kind)).toEqual(["delete", "delete", "write", "write"]);
    expect(plan.ops.map((o) => o.path)).toEqual(["sub/deep.txt", "del.txt", "new.txt", "sub/n2.txt"]);
  });

  test("case only delete plus write merges to one rename when insensitive", () => {
    const { rootA, rootB, state } = scratch2("case");
    writeFileSync(join(rootA, "a.txt"), "same");
    writeFileSync(join(rootB, "A.txt"), "same");
    const nowTree = snap(rootA, state);
    const targetTree = snap(rootB, state);
    expect(planRestore(state, nowTree, targetTree, { caseInsensitive: true })).toEqual({
      ops: [{ kind: "rename", from: "a.txt", path: "A.txt", before: sha256Hex("same"), after: sha256Hex("same") }],
      notRestored: [],
    });
    expect(planRestore(state, nowTree, targetTree, { caseInsensitive: false })).toEqual({
      ops: [
        { kind: "delete", path: "a.txt", before: sha256Hex("same") },
        { kind: "write", path: "A.txt", before: null, after: sha256Hex("same") },
      ],
      notRestored: [],
    });
  });
});
