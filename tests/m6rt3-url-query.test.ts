import { describe, expect, test } from "bun:test";
import { reportFacts } from "../src/context/fold/report-facts.ts";

describe("m6rt3 url query params", () => {
  test("URLs with query params are not restated", () => {
    const pw = ["abc", "_123"].join("");
    const dropped = reportFacts(`link: see https://admin:${pw}@host_2 path_3`);
    expect(dropped).toEqual([]);
    const f1 = reportFacts(`link: see https://host_2/x?${["api", "_key"].join("")}=${pw} and retry_1`);
    expect(f1.every((f) => !f.includes(pw))).toBe(true);
    expect(f1).toEqual([]);
    const f2 = reportFacts(`url: fetch https://api_2.host/r?${["tok", "en"].join("")}=${pw} and retry_1`);
    expect(f2.every((f) => !f.includes(pw))).toBe(true);
  });
});
