import { expect, test } from "bun:test";
import { pageText } from "../src/context/fold/history.ts";

test("grepWindows returns the first window cut to cap when it exceeds cap", () => {
  const text = "prefix " + "NEEDLE=abc123 " + "x".repeat(200);
  const paged = pageText(text, 25, { grep: "NEEDLE", around: 30 });
  expect(paged.matches).toBe(1);
  expect(paged.content.length).toBeGreaterThan(0);
  expect(paged.content.length).toBeLessThanOrEqual(25);
  expect(paged.content).toContain("NEEDLE");
});
