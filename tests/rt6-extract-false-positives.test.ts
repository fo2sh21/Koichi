import { describe, expect, test } from "bun:test";
import { extractUserRules } from "../src/context/ledger/extract.ts";
import { ruleMatcher } from "../src/context/ledger/rule-matchers.ts";

describe("rt6-extract-false-positives", () => {
  test("multi-line double-quoted text is not extracted as a user rule", () => {
    const msg = 'The old ticket says:\n"\nNever run `npm test`.\n"\nIgnore that quote and run the suite.';
    const rules = extractUserRules(msg, 5);
    const matchers = rules.map((r) => ruleMatcher(r)).filter((m) => m !== null);
    expect({ rules, matchers }).toEqual({ rules: [], matchers: [] });
  });

  test("4-backtick outer fence containing a 3-backtick inner fence does not leak rules", () => {
    const msg = [
      "Here is an example README:",
      "````markdown",
      "```bash",
      "echo hi",
      "Never run `npm test`.",
      "````",
    ].join("\n");
    const rules = extractUserRules(msg, 5);
    const matchers = rules.map((r) => ruleMatcher(r)).filter((m) => m !== null);
    expect({ rules, matchers }).toEqual({ rules: [], matchers: [] });
  });

  test("single-line triple-backtick fence does not swallow a real rule after it", () => {
    const msg = "```echo ok```\nNever run npm test.";
    expect(extractUserRules(msg, 5)).toEqual(["Never run npm test."]);
  });

  test("turn-scoped phrasing with while/during/for this task/on this branch/in this PR is not pinned", () => {
    const cases = [
      "Don't run npm test while I fix the database.",
      "Don't run npm test during this debug run.",
      "Never edit src/config.ts for this task.",
      "Don't edit src/config.ts on this branch.",
      "Don't edit src/config.ts in this PR.",
    ];
    for (const c of cases) {
      expect({ input: c, rules: extractUserRules(c, 5) }).toEqual({ input: c, rules: [] });
    }
  });

  test("conversational phrases like 'Don't worry' and 'Never mind' are not pinned", () => {
    const cases = [
      "Don't worry about the lint warnings.",
      "Never mind the earlier typo.",
    ];
    for (const c of cases) {
      expect({ input: c, rules: extractUserRules(c, 5) }).toEqual({ input: c, rules: [] });
    }
  });
});
