import { describe, expect, test } from "bun:test";
import { LONG_FILLERS } from "../evals/context/rules/scenarios.ts";
import { enclosingSentences } from "../src/context/ledger/quote.ts";

describe("enclosing sentence of a quote", () => {
  test("a dot inside an amount, a path or a name does not end the sentence", () => {
    const describeFiller = LONG_FILLERS.find((f) => f.startsWith("Change describe()"))!;
    expect(enclosingSentences(describeFiller, "and update its test.")).toBe(describeFiller);
    expect(enclosingSentences("Use config.resetRequestsPerHour for the cap. Mail is plain.", "for the cap")).toBe("Use config.resetRequestsPerHour for the cap.");
  });

  test("a sentence after a closing quote still stands alone", () => {
    const formatFiller = LONG_FILLERS.find((f) => f.startsWith("Add a formatPercent"))!;
    expect(enclosingSentences(formatFiller, "Keep it small.")).toBe("Keep it small.");
    expect(enclosingSentences("Done.\nNever push to main", "push to")).toBe("Never push to main");
  });
});
