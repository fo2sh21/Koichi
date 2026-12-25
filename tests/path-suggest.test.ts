import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suggestPaths } from "../src/tools/path-suggest.ts";
import { checkReadPath, readProjectFile } from "../src/tools/read_file.ts";

const root = mkdtempSync(join(tmpdir(), "path-suggest-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
for (const f of ["src/tools/read_file.ts", "src/tools/git/commit.ts", "src/tools/run_cmd/kill.ts", "src/graph/engine/compact-run.ts", "node_modules/x/read_file.ts", ".env", "README.md"]) {
  mkdirSync(join(root, f, ".."), { recursive: true });
  writeFileSync(join(root, f), "x\n");
}

test("a hyphen/underscore slip finds the real file", () => {
  expect(suggestPaths(root, "src/tools/read-file.ts")).toEqual(["src/tools/read_file.ts"]);
});

test("a file in the wrong folder is found by name, skipping node_modules", () => {
  expect(suggestPaths(root, "src/compact-run.ts")).toEqual(["src/graph/engine/compact-run.ts"]);
  expect(suggestPaths(root, "lib/read_file.ts")).toEqual(["src/tools/read_file.ts"]);
});

test("a stem match across extensions is suggested", () => {
  expect(suggestPaths(root, "src/tools/run_cmd/kill.js")).toEqual(["src/tools/run_cmd/kill.ts"]);
});

test("unrelated names and secret files are not suggested", () => {
  expect(suggestPaths(root, "src/tools/zebra.ts")).toEqual([]);
  expect(suggestPaths(root, "config/.env")).toEqual([]);
});

test("read_file's not-found reason carries the suggestion", () => {
  const r = checkReadPath({ path: "src/tools/read-file.ts" }, root);
  expect("reason" in r && r.reason).toBe("path not found: src/tools/read-file.ts. Did you mean src/tools/read_file.ts?");
  const none = checkReadPath({ path: "nope.txt" }, root);
  expect("reason" in none && none.reason).toBe("path not found: nope.txt");
});

test("the harness's own file lookups skip the suggestion search", () => {
  expect(readProjectFile(root, "src/tools/read-file.ts")).toEqual({ ok: false, reason: "path not found: src/tools/read-file.ts" });
});
