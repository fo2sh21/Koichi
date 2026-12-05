import { afterAll, expect, test } from "bun:test";
import { utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { diffTrees } from "../src/core/store/diff.ts";
import { snapshotWorkspace } from "../src/core/store/snapshot.ts";
import { cleanup, scratch } from "./torture/fixtures.ts";

afterAll(cleanup);

function rewriteKeepingMtime(name: string, first: string, second: string) {
  const s = scratch(name);
  const abs = join(s.root, "f.txt");
  const t0 = (Math.floor(Date.now()) - 5000) / 1000;
  writeFileSync(abs, first);
  utimesSync(abs, t0, t0);
  const a = snapshotWorkspace({ rootReal: s.root, stateDir: s.stateDir });
  writeFileSync(abs, second);
  utimesSync(abs, t0, t0);
  const b = snapshotWorkspace({ rootReal: s.root, stateDir: s.stateDir });
  return { s, a, b };
}

test("#174: same-size new content with the old mtime put back still changes the tree", () => {
  const { s, a, b } = rewriteKeepingMtime("rt1-174-tree", "aaa", "bbb");
  expect(b.treeRef).not.toBe(a.treeRef);
  expect(diffTrees(s.stateDir, a.treeRef, b.treeRef).map((c) => c.rel)).toEqual(["f.txt"]);
});

test("#174: a secret written with the same size and the old mtime is still classified secret", () => {
  const secret = ["ghp_", "A".repeat(36)].join("");
  const { a, b } = rewriteKeepingMtime("rt1-174-secret", "x".repeat(secret.length), secret);
  expect(a.skipped.secret).toEqual([]);
  expect(b.skipped.secret).toEqual(["f.txt"]);
});

test("#174: an untouched file is still served from the cache", () => {
  const s = scratch("rt1-174-warm");
  writeFileSync(join(s.root, "f.txt"), "same");
  const t0 = (Math.floor(Date.now()) - 5000) / 1000;
  utimesSync(join(s.root, "f.txt"), t0, t0);
  snapshotWorkspace({ rootReal: s.root, stateDir: s.stateDir });
  expect(snapshotWorkspace({ rootReal: s.root, stateDir: s.stateDir }).stats.hashed).toBe(0);
});
