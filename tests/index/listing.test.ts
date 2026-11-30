import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isIgnored, parseIgnore } from "../../src/index/ignore.ts";
import { listIndexable, readIndexable } from "../../src/index/listing.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function put(root: string, rel: string, text: string): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

describe("gitignore matching", () => {
  test("unanchored, anchored, dir-only, negation and **", () => {
    const l = [parseIgnore("", "*.log\n/build\ndist/\n!keep.log\ndocs/**/gen\n# c\n")];
    expect(isIgnored(l, "a.log", false)).toBe(true);
    expect(isIgnored(l, "x/y/a.log", false)).toBe(true);
    expect(isIgnored(l, "x/keep.log", false)).toBe(false);
    expect(isIgnored(l, "build", true)).toBe(true);
    expect(isIgnored(l, "src/build", true)).toBe(false);
    expect(isIgnored(l, "dist", true)).toBe(true);
    expect(isIgnored(l, "dist", false)).toBe(false);
    expect(isIgnored(l, "pkg/dist", true)).toBe(true);
    expect(isIgnored(l, "docs/a/b/gen", true)).toBe(true);
  });

  test("character classes, negated classes and escapes", () => {
    const l = [parseIgnore("", ["[._]*.sw[a-p]", ".v[0-9]*/", "[!a]x.ts", String.raw`\#lit`].join("\n"))];
    expect(isIgnored(l, "src/.foo.swp", false)).toBe(true);
    expect(isIgnored(l, "_x.swq", false)).toBe(false);
    expect(isIgnored(l, ".v12", true)).toBe(true);
    expect(isIgnored(l, ".vx", true)).toBe(false);
    expect(isIgnored(l, "bx.ts", false)).toBe(true);
    expect(isIgnored(l, "ax.ts", false)).toBe(false);
    expect(isIgnored(l, "#lit", false)).toBe(true);
    expect(isIgnored(l, "a.b", false)).toBe(false);
  });

  test("a nested layer only applies under its base and wins over the root", () => {
    const l = [parseIgnore("", "*.gen.ts\n"), parseIgnore("pkg", "!*.gen.ts\nlocal.ts\n")];
    expect(isIgnored(l, "a.gen.ts", false)).toBe(true);
    expect(isIgnored(l, "pkg/a.gen.ts", false)).toBe(false);
    expect(isIgnored(l, "pkg/sub/local.ts", false)).toBe(true);
    expect(isIgnored(l, "local.ts", false)).toBe(false);
  });
});

describe("listing", () => {
  test("lists source files and skips ignored, floor, link, big and minified files", () => {
    const root = tmp("lma-idx-list-");
    const outside = tmp("lma-idx-out-");
    put(outside, "leak.ts", "export const leak = 1;\n");
    put(root, ".gitignore", "build/\nnode_modules/\n");
    put(root, "src/a.ts", "export const a = 1;\n");
    put(root, "src/b.py", "def b():\n  pass\n");
    put(root, "src/c.tsx", "export const C = () => null;\n");
    put(root, "src/readme.md", "# no\n");
    put(root, "build/out.js", "x\n");
    put(root, "node_modules/dep/index.js", "x\n");
    put(root, ".git/hooks/h.js", "x\n");
    put(root, ".koichi/tool.ts", "x\n");
    put(root, ".env.local.ts", "export const KEY = 'x';\n");
    put(root, "state/blob.ts", "x\n");
    put(root, "vendor/lib.min.js", "x\n");
    put(root, "big.ts", "x".repeat(2000));
    symlinkSync(outside, join(root, "linked"), "junction");
    const l = listIndexable(root, { stateDir: join(root, "state"), maxBytes: 1000 });
    expect(l.files.map((f) => f.rel)).toEqual(["src/a.ts", "src/b.py", "src/c.tsx"]);
    expect(l.files.map((f) => f.lang)).toEqual(["typescript", "python", "tsx"]);
    expect(l.skipped.link).toBe(1);
    expect(l.skipped.size).toBe(1);
    expect(l.skipped.ignored).toBe(2);
    expect(l.skipped.floor).toBeGreaterThanOrEqual(4);
  });

  test("reads check the opened file: links out, floor paths, binary and minified are refused", () => {
    const root = tmp("lma-idx-read-");
    const outside = tmp("lma-idx-out2-");
    put(outside, "leak.ts", "export const leak = 1;\n");
    symlinkSync(outside, join(root, "linked"), "junction");
    put(root, "ok.ts", "export const ok = 1;\n");
    put(root, ".koichi/x.ts", "x\n");
    put(root, "bin.ts", "a\u0000b");
    put(root, "wide.js", "x".repeat(5000));
    const o = { stateDir: join(root, "state") };
    expect(readIndexable(root, "ok.ts", o)).toMatchObject({ ok: true, text: "export const ok = 1;\n" });
    expect(readIndexable(root, "linked/leak.ts", o)).toEqual({ ok: false, reason: "outside" });
    expect(readIndexable(root, "../escape.ts", o)).toEqual({ ok: false, reason: "outside" });
    expect(readIndexable(root, ".koichi/x.ts", o)).toEqual({ ok: false, reason: "floor" });
    expect(readIndexable(root, "bin.ts", o)).toEqual({ ok: false, reason: "binary" });
    expect(readIndexable(root, "wide.js", o)).toEqual({ ok: false, reason: "minified" });
    expect(readIndexable(root, "gone.ts", o)).toEqual({ ok: false, reason: "missing" });
  });
});

test("the walker's precomputed floor check agrees with the per-path checks", async () => {
  const { canonicalFloorChecker, isPolicyWritePath, isSecretPath } = await import("../../src/tools/path-policy.ts");
  const root = tmp("lma-idx-floor-");
  const state = join(root, "state");
  const check = canonicalFloorChecker(state, root);
  const rels = ["src/a.ts", ".env", ".env.local", "x/.ssh/id", "state", "state/i.db", "k.pem", ".koichi/policy.json", ".koichi/config.local.json", "config.json", ".git/config", "docs/readme.md"];
  for (const rel of rels) {
    const abs = join(root, rel);
    expect([rel, check(abs)]).toEqual([rel, isSecretPath(abs, state) || isPolicyWritePath(abs, root)]);
  }
});
