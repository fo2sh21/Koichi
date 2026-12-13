import { describe, expect, test } from "bun:test";
import { reportFacts } from "../src/context/fold/report-facts.ts";
import { valueFacts } from "../src/context/fold/value-facts.ts";

describe("m6rt3 dotted names", () => {
  test("valueFacts drops dotted multiword names like underscore forms", () => {
    const v = ["84729", "561"].join("");
    const dot = ".";
    expect(valueFacts(`${["api", "key"].join("_")}=${v}`)).toEqual([]);
    expect(valueFacts(`${["access", "key"].join("_")}=${v}`)).toEqual([]);
    expect(valueFacts(`${["private", "key"].join("_")}=${v}`)).toEqual([]);
    expect(valueFacts(`${["api", "key"].join(dot)}=${v}`)).toEqual([]);
    expect(valueFacts(`${["access", "key"].join(dot)}=${v}`)).toEqual([]);
    expect(valueFacts(`${["private", "key"].join(dot)}=${v}`)).toEqual([]);
  });

  test("reportFacts drops dotted names in colon, JSON and table labels", () => {
    const dot = ".";
    const apiKey = ["api", "key"].join(dot);
    const v = ["84729", "561"].join("");
    expect(reportFacts(`${apiKey}: abc_1 def_2`)).toEqual([]);
    expect(reportFacts(`{"${apiKey}": 12345}`)).toEqual([]);
    const out = ["| name | value |", "| --- | --- |", `| ${apiKey} | ${v} |`].join("\n");
    const facts = reportFacts(out);
    expect(facts.every((f) => !f.includes(v))).toBe(true);
  });
});
