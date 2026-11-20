import { describe, expect, test } from "bun:test";
import { appendUnresolvedVerifierErrors, stripUnresolvedVerifierErrors } from "../src/context/summary.ts";

describe("Repro 5: stripUnresolvedVerifierErrors stops at markdown ## heading inside an error", () => {
  test("strips the entire unresolved verifier errors section even if an error contains a ## line", () => {
    const base = "## Goal\nfix\n\n## Done\nx\n\n(This summary replaces events 1–5 of the run log.)";
    const errWithHeading = "test suite failed:\n## Assertion details\nexpected 1 to be 2";
    const combined = appendUnresolvedVerifierErrors(base, [errWithHeading]);
    const stripped = stripUnresolvedVerifierErrors(combined);
    expect(stripped).toBe(base);
  });
});
