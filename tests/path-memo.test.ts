import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { canonicalPathMemo, realpath, withPathMemo } from "../src/tools/path-memo.ts";
import { resolveInAllowedRoots } from "../src/tools/paths.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
const tempRoot = (): string => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "path-memo-")));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("a folder swapped for a link between two checks is refused by the second", () => {
  const root = tempRoot();
  const outside = tempRoot();
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.txt"), "inside");
  writeFileSync(join(outside, "a.txt"), "outside");
  const read = () => check("read_file", { path: "src/a.txt" }, { mode: "build", projectRoot: root, registry: defaultRegistry() });

  expect(read().verdict).toBe("allow");
  renameSync(join(root, "src"), join(root, "old"));
  symlinkSync(outside, join(root, "src"), "junction");
  expect(read()).toMatchObject({ verdict: "deny", reason: "path escapes project root: src/a.txt" });
});

test("a link to a folder inside the root is still refused", () => {
  const root = tempRoot();
  mkdirSync(join(root, "real", "deep"), { recursive: true });
  writeFileSync(join(root, "real", "deep", "a.txt"), "x");
  symlinkSync(join(root, "real"), join(root, "link"), "junction");

  expect(resolveInAllowedRoots(root, [], "link/deep/a.txt")).toEqual({ status: "escape" });
  expect(resolveInAllowedRoots(root, [], "real/deep/a.txt")).toMatchObject({
    status: "ok",
    abs: join(root, "real", "deep", "a.txt"),
  });
  expect(resolveInAllowedRoots(root, [], "real/deep/a.txt/b")).toMatchObject({ status: "unreadable" });
  expect(resolveInAllowedRoots(root, [], "real/none/b")).toMatchObject({ status: "missing" });
});

test("the memo ends with the decision, also when it throws", () => {
  const root = tempRoot();
  withPathMemo(() => {
    expect(realpath(root)).toBe(root);
    expect(withPathMemo(() => canonicalPathMemo())).toBe(canonicalPathMemo());
    expect(canonicalPathMemo()).toBeDefined();
  });
  expect(canonicalPathMemo()).toBeUndefined();
  expect(() => withPathMemo(() => { throw new Error("stop"); })).toThrow("stop");
  expect(canonicalPathMemo()).toBeUndefined();
});
