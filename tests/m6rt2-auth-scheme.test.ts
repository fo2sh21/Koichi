import { describe, expect, test } from "bun:test";
import { reportFacts } from "../src/context/fold/report-facts.ts";

describe("m6rt2 auth-scheme case", () => {
  test("lowercase bearer/basic values are dropped like capitalized ones", () => {
    expect(reportFacts("auth: Bearer abc123 def_456")).toEqual([]);
    expect(reportFacts("auth: bearer abc123 def_456")).toEqual([]);
    expect(reportFacts("auth: Basic abc123 def_456")).toEqual([]);
    expect(reportFacts("auth: basic abc123 def_456")).toEqual([]);
  });
});
