import { afterAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../src/core/state-dir.ts";
import { writePack } from "../src/core/store/packs.ts";
import { checkOpPath } from "../src/core/store/restore-paths.ts";
import { planRestore } from "../src/core/store/restore-plan.ts";
import { encodeTree, type TreeEntry } from "../src/core/store/tree.ts";
import { cleanup, scratch } from "./torture/fixtures.ts";

afterAll(cleanup);

function putTree(stateDir: string, entries: TreeEntry[]): string {
  const data = encodeTree(entries);
  writePack(stateDir, "tree", [{ hash: sha256Hex(data), kind: "tree", data }]);
  return sha256Hex(data);
}

function blob(stateDir: string, name: string, text: string): TreeEntry {
  const data = Buffer.from(text);
  writePack(stateDir, "blob", [{ hash: sha256Hex(data), kind: "blob", data }]);
  return { kind: "f", name, hash: sha256Hex(data), size: data.length };
}

test("#186: a restore never plans writes into a .git folder, at any depth or spelling", () => {
  const s = scratch("rt2-186-plan");
  const refs = putTree(s.stateDir, [blob(s.stateDir, "main", "0".repeat(40))]);
  const git = putTree(s.stateDir, [blob(s.stateDir, "HEAD", "ref: refs/heads/evil"), { kind: "t", name: "refs", hash: refs, size: null }]);
  const sub = putTree(s.stateDir, [{ kind: "t", name: ".GIT", hash: git, size: null }, blob(s.stateDir, "x.ts", "x")]);
  const target = putTree(s.stateDir, [
    { kind: "t", name: ".git", hash: git, size: null },
    { kind: "t", name: "GIT~1", hash: git, size: null },
    { kind: "t", name: "pkg", hash: sub, size: null },
    blob(s.stateDir, "ok.txt", "c"),
  ]);
  const plan = planRestore(s.stateDir, putTree(s.stateDir, []), target, { caseInsensitive: false, windowsNames: false });
  expect(plan.ops.map((o) => o.path)).toEqual(["ok.txt", "pkg/x.ts"]);
  expect(plan.notRestored).toEqual([".git", "GIT~1", "pkg/.GIT"]);
});

test("#186: the apply-time path gate refuses .git paths", () => {
  const s = scratch("rt2-186-gate");
  mkdirSync(join(s.root, ".git", "refs", "heads"), { recursive: true });
  for (const p of [".git/HEAD", ".git/refs/heads/main", ".git/index", "pkg/.Git/config", "GIT~1/HEAD"]) {
    expect(() => checkOpPath(s.root, p, { stateDir: s.stateDir })).toThrow(/invalid restore path/);
  }
  expect(() => checkOpPath(s.root, ".git/refs/heads/main", { stateDir: s.stateDir })).toThrow(/git metadata folder/);
  expect(checkOpPath(s.root, "src/.gitignore", { stateDir: s.stateDir })).toBe(join(s.root, "src", ".gitignore"));
});
