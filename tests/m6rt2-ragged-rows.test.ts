import { describe, expect, test } from "bun:test";
import { reportFacts } from "../src/context/fold/report-facts.ts";

describe("m6rt2 ragged rows", () => {
  test("one ragged row does not discard the valid rows after it", () => {
    const out = [
      "| name | value |",
      "| --- | --- |",
      "| bad | x | y |",
      "| good | 123 |",
    ].join("\n");
    expect(reportFacts(out)).toContain("good value=123");
  });

  test("a pipe inside a cell does not discard the valid rows after it", () => {
    const out = [
      "| name | value |",
      "| --- | --- |",
      "| a | b | c 1 |",
      "| good | 456 |",
    ].join("\n");
    expect(reportFacts(out)).toContain("good value=456");
  });
});
