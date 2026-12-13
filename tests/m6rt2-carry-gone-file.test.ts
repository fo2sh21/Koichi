import { expect, test } from "bun:test";
import { filesReadBlock } from "../src/context/fold/read-carry.ts";
import type { FoldEntry } from "../src/context/fold/index-build.ts";

test("a read entry whose file is gone is still accounted for", async () => {
  const entries: FoldEntry[] = [
    { kind: "read", seq: 3, path: "gone.txt", sha256: "abc", truncated: false },
  ];
  const block = filesReadBlock(entries, () => null);
  expect(block === "" ? "DROPPED_SILENTLY" : block).toContain("gone.txt");
});
