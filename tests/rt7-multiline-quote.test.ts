import { describe, expect, test } from "bun:test";
import { extractUserRules } from "../src/context/ledger/extract.ts";

describe("rt7-multiline-quote (#341)", () => {
  test("does not swallow a real rule between two unrelated single-line quotes", () => {
    const msg = [
      'Use "tabs" instead of spaces.',
      "Never push to main.",
      'Rename the file to "index.ts".',
    ].join("\n");
    expect(extractUserRules(msg, 5)).toEqual(["Never push to main."]);
  });

  test("strips a genuine multi-line quote even after an earlier single-line quote", () => {
    const msg = [
      'Use "tabs" and ignore this old quote: "',
      "Never run npm test.",
      '"',
      "Never force push.",
    ].join("\n");
    expect(extractUserRules(msg, 5)).toEqual(["Never force push."]);
  });

  test("does not swallow rules after an unclosed stray quote", () => {
    const msg = ['Skip "typo', "Never push to main."].join("\n");
    expect(extractUserRules(msg, 5)).toEqual(["Never push to main."]);
  });

  test("does not swallow a rule between two unrelated single-line curly quotes", () => {
    const msg = [
      "Use “tabs” instead of spaces.",
      "Never push to main.",
      "Rename the file to “index.ts”.",
    ].join("\n");
    expect(extractUserRules(msg, 5)).toEqual(["Never push to main."]);
  });
});
