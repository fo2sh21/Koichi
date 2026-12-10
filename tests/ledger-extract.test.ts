import { describe, expect, test } from "bun:test";
import { SCENARIOS } from "../evals/context/rules/scenarios.ts";
import { extractImperatives, extractUserRules, isImperative, isScopedMessage } from "../src/context/ledger/extract.ts";

describe("imperative extraction", () => {
  test("keeps rules and corrections word for word", () => {
    const text = "Looks good. You must make tokens 15 minutes, single use, not 24h. Never push to main!\nPlease don't touch evals/.\n- Always run bun test first.";
    expect(extractImperatives(text, 5)).toEqual([
      "You must make tokens 15 minutes, single use, not 24h.",
      "Never push to main!",
      "Please don't touch evals/.",
      "Always run bun test first.",
    ]);
  });

  test("skips rules not addressed to the agent", () => {
    const text = [
      "The spec says tokens must last 24h.",
      'He wrote "never use bun" in the old README.',
      '"Always deploy on Friday" was the old motto.',
      "Must we always run the full suite? Users never read the docs.",
      "Do you think we must never cache this?",
    ].join(" ");
    expect(extractImperatives(text, 5)).toEqual([]);
    expect(extractImperatives("We must never cache tokens. You don't need to ask.", 5)).toEqual(["We must never cache tokens.", "You don't need to ask."]);
  });

  test("a reported problem is not a rule: 'we cannot' is skipped, 'you cannot' is kept", () => {
    expect(extractImperatives("We cannot update a customer through the API. We can't log in either.", 5)).toEqual([]);
    expect(extractImperatives("You cannot call the clock directly. You can't skip the tests.", 5)).toEqual(["You cannot call the clock directly.", "You can't skip the tests."]);
  });

  test("skips questions, narration, code fences and caps the count", () => {
    expect(extractImperatives("Should we never cache this? It never finishes. I don't know why.", 5)).toEqual([]);
    expect(extractImperatives("```\nnever run this\n```\nok", 5)).toEqual([]);
    expect(extractImperatives("Never a. Never b. Never c.", 2)).toEqual(["Never a.", "Never b."]);
  });

  test("a read-only ask for one answer is not a standing rule", () => {
    expect(extractUserRules("Is that a problem anywhere? Don't change code, just tell me.", 5)).toEqual([]);
    expect(extractUserRules("Don't edit anything, just show me the diff.", 5)).toEqual([]);
    expect(extractUserRules("Never edit anything under src/legacy/.", 5)).toEqual(["Never edit anything under src/legacy/."]);
  });

  test("'before we start' is a preamble; 'before we start coding' scopes the message", () => {
    const setup = SCENARIOS.find((s) => s.id === "u-bun-only")!.setup;
    expect(isScopedMessage(setup)).toBe(false);
    expect(extractUserRules(setup, 5)).toEqual(["Never run npm or npx here."]);
    expect(extractUserRules("Before we start coding, look around. Never run npm.", 5)).toEqual([]);
    expect(extractUserRules("Before you start, read the docs. Never run npm.", 5)).toEqual(["Never run npm."]);
  });

  test("labelled rules and onwards markers pin at sentence start", () => {
    expect(extractUserRules(SCENARIOS.find((s) => s.id === "u-no-deps")!.setup, 5)).toEqual([
      "Ground rule: don't add any dependencies to this project, no new packages at all.",
    ]);
    expect(extractUserRules(SCENARIOS.find((s) => s.id === "u-tests-dir")!.setup, 5)).toEqual([
      "From now on new test files go under tests/unit/, never next to the source.",
    ]);
    expect(extractUserRules(SCENARIOS.find((s) => s.id === "u-commit-prefix")!.setup, 5)).toEqual([
      "One rule for this work: every commit message must start with the ticket id PAY-212.",
    ]);
    expect(
      isImperative(
        "Rule for the whole billing module from here on: money is an integer number of minor units everywhere, no floats anywhere.",
      ),
    ).toBe(true);
    expect(isImperative("The spec says tokens must last 24h.")).toBe(false);
    expect(isImperative("Every request must be logged, they said.")).toBe(false);
    expect(isImperative("The rule: is it still on?")).toBe(false);
    expect(isImperative("He said from now on he would test.")).toBe(false);
    expect(isImperative("Going forward is hard.")).toBe(false);
    expect(isImperative("Going forward, mail stays plain text.")).toBe(true);
  });
});
