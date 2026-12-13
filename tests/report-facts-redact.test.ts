import { describe, expect, test } from "bun:test";
import { reportFacts } from "../src/context/fold/report-facts.ts";

describe("reportFacts secrets", () => {
  test("colon password line yields nothing", () => {
    expect(reportFacts("password: hunter2 123")).toEqual([]);
  });

  test("bearer authorization line yields nothing", () => {
    expect(reportFacts("Authorization: Bearer abc123 xyz")).toEqual([]);
  });

  test("JSON apiKey dropped but n kept", () => {
    const v = ["sk", "live", "abcdef"].join("-");
    const facts = reportFacts(`{"apiKey": "${v}", "n": 1}`);
    expect(facts.some((f) => f.includes("apiKey"))).toBe(false);
    expect(facts).toContain("n=1");
  });

  test("env secret key=value yields nothing", () => {
    expect(reportFacts("DB_PASSWORD=84729561")).toEqual([]);
  });

  test("table token column dropped, other cells kept", () => {
    const out = ["| name | token | value |", "| --- | --- | --- |", "| foo | abc 123 | 456 |"].join("\n");
    const facts = reportFacts(out);
    expect(facts).toContain("foo value=456");
    expect(facts.every((f) => !f.includes("token") && !f.includes("abc"))).toBe(true);
  });

  test("spaced secret name and env token key yield nothing", () => {
    expect(reportFacts("db password: x1 y2")).toEqual([]);
    expect(reportFacts("GITHUB_TOKEN=1234abcd")).toEqual([]);
  });

  test("harmless token metrics are kept", () => {
    const out = ["input_tokens: 1200 of 4096 budget", "| case | tokens | ms |", "|---|---|---|", "| a | 1200 | 33 |"].join("\n");
    const facts = reportFacts(out);
    expect(facts).toContain("input_tokens: 1200 of 4096 budget");
    expect(facts).toContain("a tokens=1200 ms=33");
  });
});
