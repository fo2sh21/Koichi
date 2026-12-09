import { describe, expect, test } from "bun:test";
import { extractImperatives } from "../src/context/ledger/extract.ts";

describe("imperative extraction", () => {
  test("keeps rules and corrections word for word", () => {
    const text = "Looks good. Tokens must be 15 minutes, single use, not 24h. Never push to main!\nPlease don't touch evals/.\n- Always run bun test first.";
    expect(extractImperatives(text, 5)).toEqual([
      "Tokens must be 15 minutes, single use, not 24h.",
      "Never push to main!",
      "Please don't touch evals/.",
      "Always run bun test first.",
    ]);
  });

  test("skips questions, narration, code fences and caps the count", () => {
    expect(extractImperatives("Should we never cache this? It never finishes. I don't know why.", 5)).toEqual([]);
    expect(extractImperatives("```\nnever run this\n```\nok", 5)).toEqual([]);
    expect(extractImperatives("Never a. Never b. Never c.", 2)).toEqual(["Never a.", "Never b."]);
  });
});
