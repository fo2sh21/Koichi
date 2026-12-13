import { describe, expect, test } from "bun:test";
import { reportFacts } from "../src/context/fold/report-facts.ts";
import { valueFacts } from "../src/context/fold/value-facts.ts";

describe("m6rt3 invisible-char name evasion", () => {
  test("zero-width space in a name does not restate the value", () => {
    const v = ["84729", "561"].join("");
    const zwsp = String.fromCharCode(0x200b);
    const sneaky = ["pass", "word"].join(zwsp);
    const plain = ["pass", "word"].join("");
    expect(valueFacts(`${plain}=${v}`)).toEqual([]);
    const vf = valueFacts(`${sneaky}=${v}`);
    expect(vf.every((f) => !f.includes(v))).toBe(true);
    const table = ["| name | value |", "| --- | --- |", `| ${sneaky} | ${v} |`].join("\n");
    const facts = reportFacts(table);
    expect(facts.every((f) => !f.includes(v))).toBe(true);
  });
});
