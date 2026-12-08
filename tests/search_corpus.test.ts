import { matchesGlob } from "../src/tools/search_common.ts";
import { afterAll, describe, test, expect } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { checkListDirPath, listDirInputSchema } from "../src/tools/list_dir.ts";
import {
  buildRgArgs,
  foldSearchCorpus,
  parseRgJson,
  runTsSearch,
  searchCorpusInputSchema,
  searchCorpusTool,
} from "../src/tools/search_corpus.ts";

function mkRoot(): string {
  return mkdtempSync(join(tmpdir(), "lma-search-"));
}

function ctx(root: string, extra?: Record<string, string>) {
  return { projectRoot: root, ...(extra ?? {}) };
}

function write(root: string, rel: string, content: string | Buffer): void {
  const parts = rel.split("/");
  const dir = join(root, ...parts.slice(0, -1));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(root, ...parts), content);
}

describe("search_corpus", () => {
  test("contract: read tier with validate, resolve, run, and fold", () => {
    expect(searchCorpusTool.name).toBe("search_corpus");
    expect(searchCorpusTool.tier).toBe("read");
    expect(searchCorpusTool.effectClass).toBe("read");
    expect(typeof searchCorpusTool.validate).toBe("function");
    expect(typeof searchCorpusTool.resolve).toBe("function");
    expect(typeof searchCorpusTool.run).toBe("function");
    expect(typeof searchCorpusTool.fold).toBe("function");
  });

  test("literal match returns path, line, and text", () => {
    const root = mkRoot();
    try {
      write(root, "a.txt", "alpha needle beta\nsecond line\n");
      const out = searchCorpusTool.run({ pattern: "needle" }, ctx(root)) as {
        matches: { path: string; line: number; text: string }[];
        truncated: boolean;
      };
      expect(out.truncated).toBe(false);
      expect(out.matches).toEqual([{ path: "a.txt", line: 1, text: "alpha needle beta" }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("matching is case-insensitive by default and sorted", () => {
    const root = mkRoot();
    try {
      write(root, "sub/b.txt", "nothing\nNEEDLE upper\nneedle lower\n");
      const out = searchCorpusTool.run({ pattern: "needle" }, ctx(root)) as {
        matches: { path: string; line: number }[];
      };
      expect(out.matches.map((m) => m.line)).toEqual([2, 3]);
      expect(out.matches[0]!.path).toBe("sub/b.txt");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("caseSensitive narrows to exact case", () => {
    const root = mkRoot();
    try {
      write(root, "a.txt", "NEEDLE upper\nneedle lower\n");
      const out = searchCorpusTool.run({ pattern: "needle", caseSensitive: true }, ctx(root)) as {
        matches: { line: number }[];
      };
      expect(out.matches.map((m) => m.line)).toEqual([2]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("regex mode honors anchors", () => {
    const root = mkRoot();
    try {
      write(root, "a.txt", "alpha needle beta\nsecond line\n");
      const out = searchCorpusTool.run({ pattern: "^second", regex: true }, ctx(root)) as {
        matches: { line: number }[];
      };
      expect(out.matches.map((m) => m.line)).toEqual([2]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("invalid regex is rejected by validate", () => {
    const root = mkRoot();
    try {
      const err = searchCorpusTool.validate({ pattern: "([", regex: true }, root);
      expect(typeof err).toBe("string");
      expect(err as string).toContain("invalid regex");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("glob limits matches to one extension", () => {
    const root = mkRoot();
    try {
      write(root, "hit.txt", "needle here\n");
      write(root, "hit.md", "needle here\n");
      const out = searchCorpusTool.run({ pattern: "needle", glob: "**/*.md" }, ctx(root)) as {
        matches: { path: string }[];
      };
      expect(out.matches.map((m) => m.path)).toEqual(["hit.md"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("maxMatches caps output and marks truncated", () => {
    const root = mkRoot();
    try {
      write(root, "a.txt", "needle\n".repeat(5));
      const out = searchCorpusTool.run({ pattern: "needle", maxMatches: 2 }, ctx(root)) as {
        matches: unknown[];
        truncated: boolean;
      };
      expect(out.matches).toHaveLength(2);
      expect(out.truncated).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("skips ignored dirs, binaries, and secrets", () => {
    const root = mkRoot();
    try {
      write(root, "keep.txt", "needle kept\n");
      write(root, ".git/config", "needle git\n");
      write(root, "node_modules/x.js", "needle vendor\n");
      write(root, "pic.bin", Buffer.from([0x00, 0x01, 0x02, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65]));
      write(root, "state/s.txt", "needle secret\n");
      write(root, ".vscode/settings.json", "needle config\n");
      const out = searchCorpusTool.run({ pattern: "needle" }, ctx(root, { stateDir: join(root, "state") })) as {
        matches: { path: string }[];
      };
      expect(out.matches.map((m) => m.path)).toEqual([".vscode/settings.json", "keep.txt"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("symlinked dirs are not descended and outside targets are not read", () => {
    const root = mkRoot();
    const outside = mkRoot();
    try {
      write(root, "sub/real.txt", "linkneedle\n");
      writeFileSync(join(outside, "out.txt"), "linkneedle\n");
      try {
        symlinkSync(join(root, "sub"), join(root, "linkdir"));
        symlinkSync(join(outside, "out.txt"), join(root, "linkfile.txt"));
      } catch {
        return;
      }
      const out = searchCorpusTool.run({ pattern: "linkneedle" }, ctx(root)) as {
        matches: { path: string }[];
      };
      expect(out.matches.map((m) => m.path)).toEqual(["sub/real.txt"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("escape and missing paths are rejected, a file path is accepted", () => {
    const root = mkRoot();
    try {
      write(root, "f.txt", "needle\n");
      expect(typeof searchCorpusTool.validate({ pattern: "needle", path: ".." }, root)).toBe("string");
      expect(typeof searchCorpusTool.validate({ pattern: "needle", path: "nope" }, root)).toBe("string");
      expect(searchCorpusTool.validate({ pattern: "needle", path: "f.txt" }, root)).toBeNull();
      expect(typeof searchCorpusTool.validate({ pattern: "" }, root)).toBe("string");
      expect(() => searchCorpusTool.run({ pattern: "needle", path: ".." }, ctx(root))).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a file path searches only that file", () => {
    const root = mkRoot();
    try {
      write(root, "sub/f.ts", "needle one\nnone\nneedle two\n");
      write(root, "sub/g.ts", "needle other\n");
      write(root, "sub/deeper/f.ts", "needle deep\n");
      const res = searchCorpusTool.resolve!({ pattern: "needle", path: "sub/f.ts" }, root, {});
      expect("reason" in res).toBe(false);
      const out = searchCorpusTool.run({ pattern: "needle", path: "sub/f.ts" }, ctx(root)) as { matches: { path: string; line: number }[] };
      expect(out.matches.map((m) => `${m.path}:${m.line}`)).toEqual(["sub/f.ts:1", "sub/f.ts:3"]);
      const ts = runTsSearch((res as unknown as { checked: Parameters<typeof runTsSearch>[0] }).checked);
      expect(ts.matches.map((m) => `${m.path}:${m.line}`)).toEqual(["sub/f.ts:1", "sub/f.ts:3"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("subdir search scopes results", () => {
    const root = mkRoot();
    try {
      write(root, "a.txt", "needle top\n");
      write(root, "sub/b.txt", "needle deep\n");
      const out = searchCorpusTool.run({ pattern: "needle", path: "sub" }, ctx(root)) as {
        matches: { path: string }[];
      };
      expect(out.matches.map((m) => m.path)).toEqual(["sub/b.txt"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("parseRgJson reads canned ripgrep output", () => {
    const raw = [
      JSON.stringify({ type: "begin", data: { path: { text: "a.txt" } } }),
      JSON.stringify({
        type: "match",
        data: { path: { text: "a.txt" }, lines: { text: "hello needle\n" }, line_number: 3 },
      }),
      "not json",
      JSON.stringify({ type: "end", data: { path: { text: "a.txt" } } }),
    ].join("\n");
    expect(parseRgJson(raw)).toEqual([{ path: "a.txt", line: 3, text: "hello needle" }]);
  });

  test("buildRgArgs encodes literal, regex, and case flags", () => {
    const lit = buildRgArgs({ pattern: "a b", glob: undefined, regex: false, caseSensitive: false });
    expect(lit).toContain("--fixed-strings");
    expect(lit).toContain("-i");
    expect(lit).toContain("a b");
    const re = buildRgArgs({ pattern: "^a+", glob: "**/*.ts", regex: true, caseSensitive: true });
    expect(re).not.toContain("--fixed-strings");
    expect(re).not.toContain("-i");
    expect(re).toContain("**/*.ts");
  });

  test("foldSearchCorpus truncates long match lists with a note", () => {
    const matches = Array.from({ length: 20 }, (_, i) => ({ path: `f${i}.txt`, line: 1, text: "needle" }));
    const folded = foldSearchCorpus({ matches, truncated: false, engine: "ts" }, 120) as {
      matches: unknown[];
      truncated: boolean;
      note: string;
    };
    expect(folded.matches.length).toBeLessThan(20);
    expect(folded.truncated).toBe(true);
    expect(folded.note).toContain("matches");
  });
});

describe("glob without a slash", () => {
  test("matches the base name at any depth", () => {
    expect(matchesGlob("src/deep/a.ts", "*.ts")).toBe(true);
    expect(matchesGlob("a.ts", "*.ts")).toBe(true);
    expect(matchesGlob("src/a.md", "*.ts")).toBe(false);
    expect(matchesGlob("src/a.ts", "lib/*.ts")).toBe(false);
  });
});

describe("empty-optional-path", () => {
  const root = mkdtempSync(join(tmpdir(), "empty-path-"));
  mkdirSync(join(root, "files"), { recursive: true });
  writeFileSync(join(root, "files", "hooli_Q4_2025.txt"), "vendor: hooli\ntotal: 4242\n");
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("search_corpus accepts path \"\" and searches from the root", () => {
    const args = { pattern: "hooli", path: "", caseSensitive: false, regex: false, maxMatches: 50 };
    expect(searchCorpusInputSchema.safeParse(args).success).toBe(true);
    expect(JSON.stringify(searchCorpusTool.validate!(args, root))).not.toContain("path");
    const out = searchCorpusTool.run(args, { projectRoot: root } as never) as { matches: { path: string }[] };
    expect(out.matches.map((m) => m.path)).toEqual(["files/hooli_Q4_2025.txt"]);
  });
  test("list_dir accepts path \"\" as the root", () => {
    expect(listDirInputSchema.safeParse({ path: "" }).success).toBe(true);
    const r = checkListDirPath({ path: "" }, root);
    expect("reason" in r ? r.reason : undefined).toBeUndefined();
  });
});
