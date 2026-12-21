import { expect, test } from "bun:test";
import { pageText } from "../src/context/fold/history.ts";

test("grepWindows keeps exact offsets after Unicode case-folding expansion", () => {
  const text = "İ".repeat(20) + " COMPACT_TOKEN=xyz999 " + "pad".repeat(50);
  const paged = pageText(text, 6000, { grep: "COMPACT_TOKEN", around: 10 });
  expect(paged.matches).toBe(1);
  expect(paged.content).toContain("COMPACT_TOKEN=xyz999");
});
