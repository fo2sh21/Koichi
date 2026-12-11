import { expect, test } from "bun:test";
import { formatLineCounts, lineCounts } from "../src/tools/line-counts.ts";

test("formats added and removed counts", () => {
  expect(formatLineCounts({ added: 3, removed: 1 })).toBe("+3 -1");
  expect(formatLineCounts({ added: 0, removed: 0 })).toBe("no changes");
  expect(formatLineCounts(lineCounts("a\nb\n", "a\nc\nd\n"))).toBe("+2 -1");
});
