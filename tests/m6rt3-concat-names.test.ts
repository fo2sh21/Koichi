import { describe, expect, test } from "bun:test";
import { reportFacts } from "../src/context/fold/report-facts.ts";
import { valueFacts } from "../src/context/fold/value-facts.ts";

describe("m6rt3 concat names", () => {
  test("valueFacts drops concat/camel names like separated forms", () => {
    const v = ["84729", "561"].join("");
    const priv = ["private", "key"].join("_");
    const sec = ["secret", "key"].join("_");
    const acc = ["access", "key"].join("_");
    expect(valueFacts(`${priv}=${v}`)).toEqual([]);
    expect(valueFacts(`${sec}=${v}`)).toEqual([]);
    expect(valueFacts(`${acc}=${v}`)).toEqual([]);
    expect(valueFacts(`${["api", "Key"].join("")}=${v}`)).toEqual([]);
    expect(valueFacts(`${["private", "key"].join("")}=${v}`)).toEqual([]);
    expect(valueFacts(`${["private", "Key"].join("")}=${v}`)).toEqual([]);
    expect(valueFacts(`${["secret", "key"].join("")}=${v}`)).toEqual([]);
    expect(valueFacts(`${["secret", "Key"].join("")}=${v}`)).toEqual([]);
    expect(valueFacts(`${["access", "key"].join("")}=${v}`)).toEqual([]);
    expect(valueFacts(`${["access", "Key"].join("")}=${v}`)).toEqual([]);
  });

  test("reportFacts drops concat names in colon, JSON and table labels", () => {
    expect(reportFacts(`${["private", "key"].join("_")}: abc_1 def_2`)).toEqual([]);
    expect(reportFacts(`${["private", "Key"].join("")}: abc_1 def_2`)).toEqual([]);
    expect(reportFacts(`{"${["secret", "Key"].join("")}": "abc_1"}`)).toEqual([]);
    const out = ["| name | value |", "| --- | --- |", `| ${["access", "Key"].join("")} | 84729561 |`].join("\n");
    const facts = reportFacts(out);
    expect(facts.every((f) => !f.includes("84729561"))).toBe(true);
  });
});
