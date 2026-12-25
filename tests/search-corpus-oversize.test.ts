import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldSearchCorpus, searchCorpusTool, type SearchCorpusOutput } from "../src/tools/search_corpus.ts";

let root: string;
const savedPath = process.env.PATH;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "search-oversize-"));
  writeFileSync(join(root, "big.log"), `header\nalpha NEEDLE_4c91\n${"padding line\n".repeat(180_000)}`);
  writeFileSync(join(root, "big.bin"), Buffer.alloc(3_000_000));
  writeFileSync(join(root, "small.txt"), "other\n");
});
afterEach(() => {
  process.env.PATH = savedPath;
  rmSync(root, { recursive: true, force: true });
});

const search = (args: Record<string, unknown>): SearchCorpusOutput =>
  searchCorpusTool.run({ pattern: "NEEDLE_4c91", ...args }, { projectRoot: root } as never) as SearchCorpusOutput;

describe("files over 2 MiB in search_corpus", () => {
  for (const path of [undefined, "big.log"]) {
    test(`are searched by rg or named as skipped (path ${path ?? "project"})`, () => {
      const out = search(path ? { path } : {});
      if (out.engine === "rg") expect(out.matches).toEqual([{ path: "big.log", line: 2, text: "alpha NEEDLE_4c91" }]);
      else expect(out.truncated).toBe(true);
    });

    test(`are named as not searched by the built-in scanner (path ${path ?? "project"})`, () => {
      process.env.PATH = "";
      const out = search(path ? { path } : {});
      expect(out).toMatchObject({ engine: "ts", matches: [], truncated: true, note: "Not searched, over 2 MiB: big.log." });
    });
  }

  test("a glob that excludes them leaves the search complete", () => {
    process.env.PATH = "";
    expect(search({ glob: "*.txt" })).toEqual({ matches: [], truncated: false, engine: "ts" });
  });

  test("the match limit still marks the result truncated", () => {
    const out = search({ pattern: "padding", maxMatches: 3, path: "big.log" });
    expect(out.truncated).toBe(true);
    if (out.engine === "rg") expect(out.matches.map((m) => m.line)).toEqual([3, 4, 5]);
  });

  test("shortening the match list keeps the note", () => {
    const matches = Array.from({ length: 50 }, (_, i) => ({ path: "a.txt", line: i, text: "xxxxxxxxxx" }));
    const out = foldSearchCorpus({ matches, truncated: true, engine: "ts", note: "Not searched, over 2 MiB: big.log." }, 400) as SearchCorpusOutput;
    expect(out.note).toContain("big.log");
    expect(out.note).toContain("more matches not shown");
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(400);
  });
});
