import { describe, expect, test } from "bun:test";
import { reportFacts } from "../src/context/fold/report-facts.ts";

describe("m6rt2 dupe rows", () => {
  test("duplicate row keys are dropped like duplicate colon keys", () => {
    expect(reportFacts("foo: a_1 b_2\nfoo: c_3 d_4")).toEqual([]);
    const out = ["| name | value |", "| --- | --- |", "| foo | 111 |", "| foo | 222 |"].join("\n");
    expect(reportFacts(out)).toEqual([]);
  });
});
