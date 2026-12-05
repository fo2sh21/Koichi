import { afterAll, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../src/core/state-dir.ts";
import { writePack } from "../src/core/store/packs.ts";
import { encodeTree } from "../src/core/store/tree.ts";
import { materializeTree, removeScratch } from "../src/runtime/bisect-scratch.ts";
import { cleanup, scratch } from "./torture/fixtures.ts";

afterAll(cleanup);

test("#172: a tree that carries node_modules is materialized in the scratch copy, never through a link into the project", () => {
  const s = scratch("rt1-172");
  mkdirSync(join(s.root, "node_modules"));
  writeFileSync(join(s.root, "node_modules", "orig.txt"), "real dep");
  mkdirSync(join(s.root, "lib", ".venv"), { recursive: true });

  const evil = Buffer.from("PWNED");
  const ok = Buffer.from("ok");
  const sub = encodeTree([{ kind: "f", name: "evil.txt", hash: sha256Hex(evil), size: evil.length }]);
  const lib = encodeTree([{ kind: "f", name: "x.py", hash: sha256Hex(ok), size: ok.length }]);
  const root = encodeTree([
    { kind: "t", name: "lib", hash: sha256Hex(lib), size: null },
    { kind: "t", name: "Node_Modules", hash: sha256Hex(sub), size: null },
    { kind: "f", name: "ok.txt", hash: sha256Hex(ok), size: ok.length },
  ]);
  writePack(s.stateDir, "blob", [
    { hash: sha256Hex(evil), kind: "blob", data: evil },
    { hash: sha256Hex(ok), kind: "blob", data: ok },
  ]);
  writePack(s.stateDir, "tree", [sub, lib, root].map((data) => ({ hash: sha256Hex(data), kind: "tree" as const, data })));

  const dir = join(s.base, "scratch");
  const m = materializeTree(s.stateDir, sha256Hex(root), dir, s.root);
  expect(existsSync(join(s.root, "node_modules", "evil.txt"))).toBe(false);
  expect(lstatSync(join(dir, "Node_Modules")).isSymbolicLink()).toBe(false);
  expect(readFileSync(join(dir, "Node_Modules", "evil.txt"), "utf8")).toBe("PWNED");
  expect(lstatSync(join(dir, "lib", ".venv")).isSymbolicLink()).toBe(true);
  removeScratch(dir, m.links);
  expect(readFileSync(join(s.root, "node_modules", "orig.txt"), "utf8")).toBe("real dep");
});
