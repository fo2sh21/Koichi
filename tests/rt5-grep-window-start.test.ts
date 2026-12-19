import { expect, test } from "bun:test";
import { pageText } from "../src/context/fold/history.ts";

test("grep window at the start of the text keeps the matching text", () => {
  const text = "COMPACT_FACT_TOKEN=abc123\n" + "line\n".repeat(200);
  const paged = pageText(text, 6000, { grep: "COMPACT_FACT_TOKEN", around: 30 });

  expect(paged.matches).toBe(1);
  expect(paged.content).toContain("COMPACT_FACT_TOKEN=abc123");
  expect(paged.content).not.toContain("@-1:");
  expect(paged.content.startsWith("@0: ")).toBe(true);
});

test("a second match right after the first still pages correctly", () => {
  const text = "NEEDLE one NEEDLE two " + "x".repeat(100);
  const paged = pageText(text, 6000, { grep: "NEEDLE", around: 5 });

  expect(paged.matches).toBe(2);
  expect(paged.content).toBe("@0: NEEDLE one \n...\n@11: NEEDLE two ");
});

type Out = { exact?: boolean; note?: string; content?: string; source?: string; checkpoint?: string };

