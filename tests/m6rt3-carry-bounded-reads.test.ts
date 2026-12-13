import { expect, test } from "bun:test";
import { CARRY_MAX_CHARS, filesReadBlock } from "../src/context/fold/read-carry.ts";
import type { FoldEntry } from "../src/context/fold/index-build.ts";

test("carry reads stay bounded when every file is huge", () => {
  const count = 100;
  const each = 500_000;
  const entries: FoldEntry[] = Array.from({ length: count }, (_, i) => ({
    kind: "read",
    seq: count - i,
    path: `f${count - 1 - i}.txt`,
    sha256: "abc",
    truncated: false,
  }) as FoldEntry);

  let totalRead = 0;
  const read = (p: string, max?: number): string | null => {
    void p;
    const n = max === undefined ? each : Math.min(each, max);
    totalRead += n;
    return "z".repeat(n);
  };
  const stat = (_p: string): number | null => each;

  const block = filesReadBlock(entries, read, stat);

  expect(block.length).toBeLessThanOrEqual(CARRY_MAX_CHARS + 4096);
  expect(totalRead).toBeLessThanOrEqual(CARRY_MAX_CHARS * 2);
});
