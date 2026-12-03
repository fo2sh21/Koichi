import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../src/core/state-dir.ts";
import { diffTrees, listTreeFiles } from "../src/core/store/diff.ts";
import { rebuildPackIndex, writePack } from "../src/core/store/packs.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { encodeTree } from "../src/core/store/tree.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): { root: string; state: string } {
  const base = mkdtempSync(join(tmpdir(), `lma-storediff-${name}-`));
  dirs.push(base);
  const root = join(base, "proj");
  const state = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(state, { recursive: true });
  return { root, state };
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

describe("store diff", () => {
  test("identical trees diff empty without reading anything", () => {
    const { root, state } = scratch("identical");
    writeFileSync(join(root, "a.txt"), "A");
    const tree = snap(root, state);
    rmSync(packDir(state), { recursive: true, force: true });
    rebuildPackIndex(state);
    expect(diffTrees(state, tree, tree)).toEqual([]);
  });

  test("added, removed, and changed files report before/after", () => {
    const { root, state } = scratch("arc");
    writeFileSync(join(root, "keep.txt"), "keep");
    writeFileSync(join(root, "change.txt"), "before");
    writeFileSync(join(root, "gone.txt"), "gone");
    const a = snap(root, state);
    writeFileSync(join(root, "change.txt"), "after!");
    rmSync(join(root, "gone.txt"));
    writeFileSync(join(root, "new.txt"), "new");
    const b = snap(root, state);
    expect(diffTrees(state, a, b)).toEqual([
      {
        rel: "change.txt",
        before: { kind: "f", hash: sha256Hex("before"), size: 6 },
        after: { kind: "f", hash: sha256Hex("after!"), size: 6 },
      },
      {
        rel: "gone.txt",
        before: { kind: "f", hash: sha256Hex("gone"), size: 4 },
        after: null,
      },
      {
        rel: "new.txt",
        before: null,
        after: { kind: "f", hash: sha256Hex("new"), size: 3 },
      },
    ]);
  });

  test("unchanged subtrees are never read, even when their object is gone", () => {
    const s = scratch("skip");
    const inner = writeBlob(s.state, "inner");
    const top0 = writeBlob(s.state, "v0");
    const top1 = writeBlob(s.state, "v1");
    const beforePacks = packFiles(s.state);
    const sub = writeTree(s.state, [{ kind: "f", name: "inner.txt", hash: inner, size: 5 }]);
    const subPack = packFiles(s.state).find((f) => !beforePacks.includes(f))!;
    const rootA = writeTree(s.state, [
      { kind: "f", name: "top.txt", hash: top0, size: 2 },
      { kind: "t", name: "sub", hash: sub, size: null },
    ]);
    const rootB = writeTree(s.state, [
      { kind: "f", name: "top.txt", hash: top1, size: 2 },
      { kind: "t", name: "sub", hash: sub, size: null },
    ]);
    rmSync(join(packDir(s.state), subPack));
    rebuildPackIndex(s.state);
    expect(diffTrees(s.state, rootA, rootB)).toEqual([
      {
        rel: "top.txt",
        before: { kind: "f", hash: top0, size: 2 },
        after: { kind: "f", hash: top1, size: 2 },
      },
    ]);
    const sub2 = writeTree(s.state, [{ kind: "f", name: "inner.txt", hash: top1, size: 2 }]);
    const rootC = writeTree(s.state, [
      { kind: "f", name: "top.txt", hash: top1, size: 2 },
      { kind: "t", name: "sub", hash: sub2, size: null },
    ]);
    expect(() => diffTrees(s.state, rootA, rootC)).toThrow(/object not found/);
  });

  test("secret files appear, disappear, and turn into files, but unchanged secrets stay silent", () => {
    const { root, state } = scratch("secret");
    writeFileSync(join(root, "keep.txt"), "v1");
    writeFileSync(join(root, "sec.txt"), `deploy token ${["sk", "abcdefgh1234567890"].join("-")} end`);
    writeFileSync(join(root, "stable.txt"), `stable ${["sk", "qqqqqqqq87654321"].join("-")} here`);
    const a = snap(root, state);
    writeFileSync(join(root, "keep.txt"), "v2");
    writeFileSync(join(root, "sec.txt"), "now just plain text");
    writeFileSync(join(root, "late.txt"), `other ${["sk", "zzzzzzzz87654321"].join("-")} here`);
    const b = snap(root, state);
    expect(diffTrees(state, a, b)).toEqual([
      {
        rel: "keep.txt",
        before: { kind: "f", hash: sha256Hex("v1"), size: 2 },
        after: { kind: "f", hash: sha256Hex("v2"), size: 2 },
      },
      {
        rel: "late.txt",
        before: null,
        after: { kind: "s", hash: null, size: null },
      },
      {
        rel: "sec.txt",
        before: { kind: "s", hash: null, size: null },
        after: { kind: "f", hash: sha256Hex("now just plain text"), size: 19 },
      },
    ]);
  });

  test("a folder replaced by a file reports every file on either side, and back", () => {
    const { root, state } = scratch("swap");
    mkdirSync(join(root, "node"), { recursive: true });
    writeFileSync(join(root, "node", "inner.txt"), "inner");
    const a = snap(root, state);
    rmSync(join(root, "node"), { recursive: true });
    writeFileSync(join(root, "node"), "flat");
    const b = snap(root, state);
    expect(diffTrees(state, a, b)).toEqual([
      {
        rel: "node",
        before: null,
        after: { kind: "f", hash: sha256Hex("flat"), size: 4 },
      },
      {
        rel: "node/inner.txt",
        before: { kind: "f", hash: sha256Hex("inner"), size: 5 },
        after: null,
      },
    ]);
    expect(diffTrees(state, b, a)).toEqual([
      {
        rel: "node",
        before: { kind: "f", hash: sha256Hex("flat"), size: 4 },
        after: null,
      },
      {
        rel: "node/inner.txt",
        before: null,
        after: { kind: "f", hash: sha256Hex("inner"), size: 5 },
      },
    ]);
  });

  test("x entries count as absent, including a folder that became x", () => {
    const s = scratch("xentries");
    const innerBlob = writeBlob(s.state, "inner");
    const emptyBlob = writeBlob(s.state, "kept");
    const child = writeTree(s.state, [{ kind: "f", name: "inner.txt", hash: innerBlob, size: 5 }]);
    const withFolder = writeTree(s.state, [
      { kind: "f", name: "kept.txt", hash: emptyBlob, size: 4 },
      { kind: "t", name: "sub", hash: child, size: null },
      { kind: "x", name: "ghost.txt", hash: null, size: null },
    ]);
    const folderBecameX = writeTree(s.state, [
      { kind: "f", name: "kept.txt", hash: emptyBlob, size: 4 },
      { kind: "x", name: "sub", hash: null, size: null },
      { kind: "x", name: "ghost.txt", hash: null, size: null },
    ]);
    expect(diffTrees(s.state, withFolder, folderBecameX)).toEqual([
      {
        rel: "sub/inner.txt",
        before: { kind: "f", hash: innerBlob, size: 5 },
        after: null,
      },
    ]);
  });

  test("listTreeFiles returns every f entry sorted by rel, skipping s and x", () => {
    const s = scratch("list");
    const one = writeBlob(s.state, "one");
    const two = writeBlob(s.state, "two");
    const child = writeTree(s.state, [{ kind: "f", name: "b.txt", hash: two, size: 3 }]);
    const root = writeTree(s.state, [
      { kind: "s", name: "sec.txt", hash: null, size: null },
      { kind: "x", name: "skip.txt", hash: null, size: null },
      { kind: "t", name: "sub", hash: child, size: null },
      { kind: "f", name: "a.txt", hash: one, size: 3 },
    ]);
    expect(listTreeFiles(s.state, root)).toEqual([
      { rel: "a.txt", hash: one, size: 3 },
      { rel: "sub/b.txt", hash: two, size: 3 },
    ]);
  });

  test("invalid trees and missing objects propagate", () => {
    const s = scratch("bad");
    const badData = Buffer.from("bogus", "utf8");
    const badHash = sha256Hex(badData);
    writePack(s.state, "tree", [{ hash: badHash, kind: "tree", data: badData }]);
    const good = writeTree(s.state, []);
    expect(() => diffTrees(s.state, badHash, good)).toThrow(/malformed tree line/);
    expect(() => diffTrees(s.state, good, badHash)).toThrow(/malformed tree line/);
    expect(() => diffTrees(s.state, "f".repeat(64), good)).toThrow(/object not found/);
    expect(() => listTreeFiles(s.state, badHash)).toThrow(/malformed tree line/);
  });
});
