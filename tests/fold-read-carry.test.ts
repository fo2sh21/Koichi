import { describe, expect, test } from "bun:test";
import type { FoldEntry } from "../src/context/fold/index-build.ts";
import { appendFilesRead, CARRY_FILE_MAX_CHARS, CARRY_MAX_CHARS, filesReadBlock, stripFilesRead } from "../src/context/fold/read-carry.ts";

function readEntry(seq: number, path: string): FoldEntry {
  return { kind: "read", seq, path, sha256: null, truncated: false };
}

function mapRead(files: Record<string, string | null>): (p: string) => string | null {
  return (p) => (p in files ? files[p]! : null);
}

describe("filesReadBlock", () => {
  test("dedupe keeps newest read and orders newest first", () => {
    const entries = [readEntry(1, "b.txt"), readEntry(2, "a.txt"), readEntry(3, "B.TXT")];
    const block = filesReadBlock(entries, mapRead({ "b.txt": "old", "a.txt": "aaa", "B.TXT": "new-b" }));
    const ia = block.indexOf("--- a.txt");
    const ib = block.indexOf("--- B.TXT");
    expect(ia).toBeGreaterThanOrEqual(0);
    expect(ib).toBeGreaterThanOrEqual(0);
    expect(ib).toBeLessThan(ia);
    expect(block).not.toContain("--- b.txt");
    expect(block).toContain("new-b");
  });

  test("backslash and case normalize to the same file", () => {
    const entries = [readEntry(1, "dir\\f.txt"), readEntry(5, "DIR/F.TXT")];
    const block = filesReadBlock(entries, mapRead({ "dir\\f.txt": "old", "DIR/F.TXT": "new" }));
    expect(block).toContain("--- DIR/F.TXT");
    expect(block).not.toContain("--- dir\\f.txt");
  });

  test("oversize and over-budget files land on the not-shown line", () => {
    const big = "x".repeat(CARRY_FILE_MAX_CHARS + 1);
    const block = filesReadBlock([readEntry(2, "big.txt"), readEntry(1, "small.txt")], mapRead({ "big.txt": big, "small.txt": "ok" }));
    expect(block).toContain("--- small.txt (1 lines)\nok");
    expect(block).not.toContain("--- big.txt");
    expect(block).toContain("Also read before, not shown: big.txt");
  });

  test("files past the total budget are listed, not shown", () => {
    const per = "y".repeat(1000);
    const count = Math.floor(CARRY_MAX_CHARS / 1000) + 2;
    const entries: FoldEntry[] = [];
    const files: Record<string, string> = {};
    for (let i = 0; i < count; i++) {
      entries.push(readEntry(i + 1, `f${i}.txt`));
      files[`f${i}.txt`] = per;
    }
    const block = filesReadBlock(entries, mapRead(files));
    expect(block).toContain("Also read before, not shown:");
    const shown = block.match(/^--- /gm) ?? [];
    expect(shown.length).toBeLessThan(count);
    expect(shown.length).toBeGreaterThan(0);
  });

  test("missing files are skipped and empty input gives empty string", () => {
    expect(filesReadBlock([readEntry(1, "gone.txt")], () => null)).toBe("");
    expect(filesReadBlock([], () => "x")).toBe("");
    expect(filesReadBlock([{ kind: "cmd", seq: 1, command: "ls", exitCode: 0 }], () => "x")).toBe("");
  });
});

describe("append/stripFilesRead", () => {
  test("empty block returns text unchanged and round-trips", () => {
    expect(appendFilesRead("t", "")).toBe("t");
    const block = filesReadBlock([readEntry(1, "a.txt")], mapRead({ "a.txt": "hi" }));
    expect(block.length).toBeGreaterThan(0);
    const withBlock = appendFilesRead("t", block);
    expect(withBlock).toContain("<files-read>");
    expect(stripFilesRead(withBlock)).toBe("t");
  });
});
