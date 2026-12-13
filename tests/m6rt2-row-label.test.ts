import { describe, expect, test } from "bun:test";
import { reportFacts } from "../src/context/fold/report-facts.ts";

describe("m6rt2 row-label policy", () => {
  test("table row labeled with a secret name does not restate its value", () => {
    const v = ["84729", "561"].join("");
    const pw = ["pass", "word"].join("");
    const out = ["| name | value |", "| --- | --- |", `| ${pw} | ${v} |`, "| port | 8080 |"].join("\n");
    const facts = reportFacts(out);
    expect(facts).toContain("port value=8080");
    expect(facts.every((f) => !f.includes(v))).toBe(true);
  });
});
