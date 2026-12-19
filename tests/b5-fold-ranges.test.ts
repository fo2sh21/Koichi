import { describe, expect, test } from "bun:test";
import { effectiveCodeGraph, parseCodeGraph } from "../src/config/code-graph-config.ts";
import type { FoldEntry } from "../src/context/fold/index-build.ts";
import { appendReadRanges, mergeLineRanges, readRangesBlock, stripReadRanges } from "../src/context/fold/read-ranges.ts";

function readEntry(seq: number, path: string, lines?: string): FoldEntry {
  return { kind: "read", seq, path, ...(lines !== undefined ? { lines } : {}), sha256: null, truncated: false };
}

describe("foldRanges read block", () => {
  test("merges overlapping and adjacent ranges per file", () => {
    expect(mergeLineRanges(["1-10 of 100", "8-15 of 100", "16-20 of 100", "30-35 of 100"])).toBe("1-20, 30-35");
    const block = readRangesBlock([
      readEntry(1, "src/a.ts", "1-10 of 100"),
      readEntry(2, "src/a.ts", "8-15 of 100"),
      readEntry(3, "SRC\\A.TS", "16-20 of 100"),
    ]);
    expect(block).toContain("SRC\\A.TS: lines 1-20");
    expect(block).not.toContain("src/a.ts");
    expect(block.split("\n")[0]).toContain("read_file");
    expect(block.split("\n")[0]).toContain("start_line");
  });

  test("writes whole file when any read had no range", () => {
    const block = readRangesBlock([readEntry(1, "a.ts", "1-10 of 100"), readEntry(2, "a.ts")]);
    expect(block).toContain("a.ts: whole file");
  });

  test("caps at 40 files newest first", () => {
    const entries: FoldEntry[] = [];
    for (let i = 1; i <= 50; i++) entries.push(readEntry(i, `f${i}.ts`, "1-5 of 10"));
    const rows = readRangesBlock(entries).split("\n").slice(1);
    expect(rows).toHaveLength(40);
    expect(rows[0]).toContain("f50.ts");
    expect(rows[39]).toContain("f11.ts");
    expect(rows.some((r) => r.includes("f10.ts"))).toBe(false);
  });

  test("lists up to 12 symbols and skips unavailable ones", () => {
    const names = Array.from({ length: 20 }, (_, i) => `s${i}`);
    const block = readRangesBlock([readEntry(1, "a.ts", "1-5 of 10"), readEntry(2, "b.ts", "1-5 of 10")], (p) => (p === "a.ts" ? names : null));
    expect(block).toContain(`symbols: ${names.slice(0, 12).join(", ")}`);
    expect(block).not.toContain("s12");
    expect(block.split("\n").find((l) => l.startsWith("b.ts:"))).not.toContain("symbols");
  });

  test("strip removes exactly the appended block", () => {
    const block = readRangesBlock([readEntry(1, "a.ts", "1-5 of 10")]);
    const base = "before\n<other>\nkeep\n</other>\nafter";
    const withBlock = appendReadRanges(base, block);
    expect(withBlock).toContain("<read-ranges>");
    expect(stripReadRanges(withBlock)).toBe(base);
    expect(stripReadRanges(base)).toBe(base);
    expect(appendReadRanges("t", "")).toBe("t");
  });

  test("foldRanges is off by default and on only when set and enabled", () => {
    expect(effectiveCodeGraph(undefined, undefined)).not.toHaveProperty("foldRanges");
    const warnings: string[] = [];
    const parsed = parseCodeGraph("cfg", { foldRanges: true }, warnings);
    expect(warnings).toEqual([]);
    expect(effectiveCodeGraph(parsed, undefined)).toMatchObject({ foldRanges: true });
    expect(effectiveCodeGraph({ enabled: false, foldRanges: true }, undefined)).not.toHaveProperty("foldRanges");
    const off: string[] = [];
    expect(effectiveCodeGraph(parseCodeGraph("cfg", { foldRanges: false }, off), undefined)).not.toHaveProperty("foldRanges");
    expect(off).toEqual([]);
  });
});
