import { describe, expect, test } from "bun:test";
import { reportFacts } from "../src/context/fold/report-facts.ts";

describe("m6rt2 url creds", () => {
  test("URL with embedded credentials is not restated", () => {
    const pw = ["pass", "_999"].join("");
    const facts = reportFacts(`link: see https://admin:${pw}@host_2 path_3`);
    expect(facts.every((f) => !f.includes(pw))).toBe(true);
    expect(facts).toEqual([]);
  });
});
