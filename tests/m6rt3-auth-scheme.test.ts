import { describe, expect, test } from "bun:test";
import { reportFacts } from "../src/context/fold/report-facts.ts";

describe("m6rt3 auth-scheme gaps", () => {
  test("scheme values are dropped in JSON facts like in colon facts", () => {
    expect(reportFacts("auth: Bearer abc123 def_456")).toEqual([]);
    expect(reportFacts('{"auth": "Bearer abc123 def_456"}')).toEqual([]);
    const table = ["| name | value |", "| --- | --- |", "| auth | Bearer abc123 def_2 |"].join("\n");
    expect(reportFacts(table)).toEqual([]);
  });

  test("tab-separated scheme is dropped like space-separated scheme", () => {
    const tab = String.fromCharCode(9);
    expect(reportFacts(`auth: bearer${tab}abc123 def_456`)).toEqual([]);
    expect(reportFacts(`auth: Basic${tab}abc123 def_456`)).toEqual([]);
  });
});
