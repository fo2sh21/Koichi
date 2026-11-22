import { describe, test, expect } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { foldListDir, listDirTool, MAX_LIST_ENTRIES } from "../src/tools/list_dir.ts";

function mkRoot(): string {
  return mkdtempSync(join(tmpdir(), "lma-list-"));
}

function ctx(root: string, extra?: Record<string, string>) {
  return { projectRoot: root, ...(extra ?? {}) };
}

function write(root: string, rel: string, content = "x"): void {
  const parts = rel.split("/");
  mkdirSync(join(root, ...parts.slice(0, -1)), { recursive: true });
  writeFileSync(join(root, ...parts), content);
}

interface Entry {
  path: string;
  type: string;
  size?: number;
}

function run(root: string, args: unknown, extra?: Record<string, string>): { entries: Entry[]; truncated: boolean } {
  return listDirTool.run(args, ctx(root, extra)) as { entries: Entry[]; truncated: boolean };
}

describe("list_dir", () => {
  test("contract: read tier with validate, resolve, run, and fold", () => {
    expect(listDirTool.name).toBe("list_dir");
    expect(listDirTool.tier).toBe("read");
    expect(listDirTool.effectClass).toBe("read");
    expect(typeof listDirTool.validate).toBe("function");
    expect(typeof listDirTool.resolve).toBe("function");
    expect(typeof listDirTool.run).toBe("function");
    expect(typeof listDirTool.fold).toBe("function");
  });

  test("lists files and dirs sorted with sizes", () => {
    const root = mkRoot();
    try {
      write(root, "b.txt", "hello");
      write(root, "sub/c.txt", "hi");
      const out = run(root, {});
      expect(out.truncated).toBe(false);
      expect(out.entries).toEqual([
        { path: "b.txt", type: "file", size: 5 },
        { path: "sub", type: "dir" },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("depth controls recursion", () => {
    const root = mkRoot();
    try {
      write(root, "a/b/c.txt", "deep");
      const shallow = run(root, { depth: 1 });
      expect(shallow.entries.map((e) => e.path)).toEqual(["a"]);
      const deep = run(root, { depth: 3 });
      expect(deep.entries.map((e) => e.path)).toEqual(["a", "a/b", "a/b/c.txt"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("glob filters entries but still descends", () => {
    const root = mkRoot();
    try {
      write(root, "hit.txt", "x");
      write(root, "miss.md", "x");
      write(root, "sub/deep.txt", "x");
      const out = run(root, { glob: "**/*.txt", depth: 2 });
      expect(out.entries.map((e) => e.path).sort()).toEqual(["hit.txt", "sub/deep.txt"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("skips ignored dirs and secrets", () => {
    const root = mkRoot();
    try {
      write(root, "keep.txt", "x");
      write(root, ".git/config", "x");
      write(root, "node_modules/x.js", "x");
      write(root, "state/s.txt", "x");
      write(root, ".vscode/settings.json", "x");
      const out = run(root, { depth: 3 }, { stateDir: join(root, "state") });
      expect(out.entries.map((e) => e.path)).toEqual([".vscode", ".vscode/settings.json", "keep.txt"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("symlinks are listed as symlink and never followed", () => {
    const root = mkRoot();
    try {
      write(root, "sub/inner.txt", "x");
      try {
        symlinkSync(join(root, "sub"), join(root, "linkdir"));
      } catch {
        return;
      }
      const out = run(root, { depth: 3 });
      const paths = out.entries.map((e) => e.path);
      expect(paths).toContain("linkdir");
      expect(out.entries.find((e) => e.path === "linkdir")!.type).toBe("symlink");
      expect(paths.some((p) => p.startsWith("linkdir/"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("junctions are listed as symlink", () => {
    if (process.platform !== "win32") return;
    const root = mkRoot();
    try {
      write(root, "sub/inner.txt", "x");
      try {
        symlinkSync(join(root, "sub"), join(root, "jdir"), "junction");
      } catch {
        return;
      }
      const out = run(root, { depth: 3 });
      expect(out.entries.find((e) => e.path === "jdir")!.type).toBe("symlink");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("escape, missing, and file paths are rejected", () => {
    const root = mkRoot();
    try {
      write(root, "f.txt", "x");
      expect(typeof listDirTool.validate({ path: ".." }, root)).toBe("string");
      expect(typeof listDirTool.validate({ path: "nope" }, root)).toBe("string");
      expect(typeof listDirTool.validate({ path: "f.txt" }, root)).toBe("string");
      expect(typeof listDirTool.validate({ depth: 0 }, root)).toBe("string");
      expect(typeof listDirTool.validate({ depth: 11 }, root)).toBe("string");
      expect(() => run(root, { path: ".." })).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("entry cap truncates large directories", () => {
    const root = mkRoot();
    try {
      mkdirSync(join(root, "many"));
      for (let i = 0; i < MAX_LIST_ENTRIES + 5; i++) {
        writeFileSync(join(root, "many", `f${i}.txt`), "x");
      }
      const out = run(root, { path: "many" });
      expect(out.entries).toHaveLength(MAX_LIST_ENTRIES);
      expect(out.truncated).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("foldListDir truncates long entry lists with a note", () => {
    const entries = Array.from({ length: 20 }, (_, i) => ({ path: `f${i}.txt`, type: "file" as const }));
    const folded = foldListDir({ entries, truncated: false }, 100) as {
      entries: unknown[];
      truncated: boolean;
      note: string;
    };
    expect(folded.entries.length).toBeLessThan(20);
    expect(folded.truncated).toBe(true);
    expect(folded.note).toContain("entries");
  });
});
