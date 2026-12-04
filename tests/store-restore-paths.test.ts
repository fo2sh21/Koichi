import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkOpPath, isCaseInsensitiveRoot } from "../src/core/store/restore-paths.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const base = mkdtempSync(join(tmpdir(), "lma-restorepaths-"));
dirs.push(base);
const root = join(base, "proj");
const state = join(base, "state");
mkdirSync(root, { recursive: true });
mkdirSync(state, { recursive: true });

const NUL = String.fromCharCode(0);
const CR = String.fromCharCode(13);

describe("store restore paths", () => {
  test("dotdot absolute backslash and nul rels throw", () => {
    expect(() => checkOpPath(root, "../escape", { stateDir: state })).toThrow();
    expect(() => checkOpPath(root, "a/../b", { stateDir: state })).toThrow();
    expect(() => checkOpPath(root, "/absolute/path", { stateDir: state })).toThrow();
    expect(() => checkOpPath(root, "C:/x", { stateDir: state })).toThrow();
    expect(() => checkOpPath(root, "a\\b", { stateDir: state })).toThrow();
    expect(() => checkOpPath(root, `a${NUL}b`, { stateDir: state })).toThrow();
    expect(() => checkOpPath(root, `a${CR}b`, { stateDir: state })).toThrow();
    expect(() => checkOpPath(root, "", { stateDir: state })).toThrow();
  });

  test("a parent that is a link to outside the root throws", () => {
    const outside = join(base, "outside");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "v.txt"), "v");
    symlinkSync(outside, join(root, "link"), "junction");
    expect(() => checkOpPath(root, "link/file.txt", { stateDir: state })).toThrow(/link/);
  });

  test("a hard-linked leaf throws", () => {
    writeFileSync(join(root, "hard.txt"), "hard");
    linkSync(join(root, "hard.txt"), join(root, "hard2.txt"));
    expect(() => checkOpPath(root, "hard.txt", { stateDir: state })).toThrow(/hard-linked/);
  });

  test("a hooks path throws", () => {
    expect(() => checkOpPath(root, ".git/hooks/x", { stateDir: state })).toThrow(/fixed floor/);
  });

  test("a normal nested missing path returns the joined absolute path", () => {
    const rel = "sub/dir/file.txt";
    expect(checkOpPath(root, rel, { stateDir: state })).toBe(join(root, "sub", "dir", "file.txt"));
    expect(existsSync(join(root, "sub"))).toBe(false);
  });

  test("isCaseInsensitiveRoot returns a boolean and creates nothing", () => {
    const before = readdirSync(root).sort();
    const out = isCaseInsensitiveRoot(root);
    expect(typeof out).toBe("boolean");
    expect(readdirSync(root).sort()).toEqual(before);
  });
});
