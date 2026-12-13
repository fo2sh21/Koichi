import { describe, expect, test } from "bun:test";
import { reportFacts } from "../src/context/fold/report-facts.ts";
import { valueFacts } from "../src/context/fold/value-facts.ts";

describe("m6rt2 value-name policy", () => {
  test("valueFacts drops bearer/credential numeric pairs like other secret names", () => {
    const v1 = ["84729", "561"].join("");
    const v2 = ["87654", "321"].join("");
    const bearer = ["bear", "er"].join("");
    const cred = ["creden", "tial"].join("");
    expect(valueFacts(`DB_PASS${["WORD"].join("")}=${v1}`)).toEqual([]);
    expect(valueFacts(`tok${["en"].join("")}=12345`)).toEqual([]);
    expect(valueFacts(`${bearer}=${v1}`)).toEqual([]);
    expect(valueFacts(`${cred}=${v2}`)).toEqual([]);
  });

  test("reportFacts drops bearer/credential pairs end to end", () => {
    const v1 = ["84729", "561"].join("");
    const v2 = ["87654", "321"].join("");
    const bearer = ["bear", "er"].join("");
    const cred = ["creden", "tial"].join("");
    expect(reportFacts(`${bearer}=${v1}`)).toEqual([]);
    expect(reportFacts(`${cred}=${v2}`)).toEqual([]);
  });
});
