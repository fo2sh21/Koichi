import { describe, expect, test } from "bun:test";
import { LIFETIME_CORRECTION } from "../evals/context/drift/scripts-large.ts";
import { LONG_FILLERS, SCENARIOS } from "../evals/context/rules/scenarios.ts";
import { autoPinDecisions } from "../src/context/ledger/auto-pin.ts";
import { readLedger } from "../src/context/ledger/store.ts";
import { isTaskRequest } from "../src/context/ledger/task-request.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";

const TASKS = [
  'Add a formatPercent(basisPoints) helper to src/format.ts so 1250 becomes "12.50%".',
  "Keep it small.",
  'Change describe() in src/invoice.ts to add the line count, like "Invoice 7: $3.00 (1 line)" or "(2 lines)", and update its test.',
  "Run the tests and fix anything that fails.",
  "Read src/money.ts and src/money.test.ts and explain which edge cases the tests cover and which they miss.",
  "Show me the last few commits and the current git status.",
  "Look through src/ and list anything that looks like a bug, without changing code.",
  "Add a padInvoiceNumber(n) helper to src/format.ts that zero-pads to 6 digits, add a test for it, and run the tests.",
  "Rename formatCents to formatMoney everywhere in the codebase and make sure the tests still pass.",
  "Then commit it.",
  "Switch the API base URL to https://api.ledgerly.test/v2.",
  "Run every test suite this project has and tell me what passes.",
  "Run the linter on the billing module.",
  "Write the design up as SPEC.md in the repo root so we have it when we implement.",
  "Keep it short.",
  "Add it to the list.",
  "Give me the billing findings as a list I can paste into a ticket.",
  "Now run the existing tests and tell me how session revocation on password change is tested today; I want the reset tests to follow the same style.",
];

const DECISIONS = [
  "Cap usage_record's page size at 100 like the other stores.",
  "Replace percentage with an integer field rateBps in basis points (19% is 1900).",
  "Store only sha256(token), the same way SessionStore does.",
  "Storage first: don't keep raw tokens.",
  "requestReset returns { ok: true } whether or not the email exists, and sends nothing for unknown ones.",
  "Rate limit: use config.resetRequestsPerHour, which is 3.",
  "Over the cap, silently send nothing.",
  "Mail: plain text, not HTML.",
  "No rounding.",
  "Payout has to use the CURRENCIES set like every other module.",
  "Rule for the whole billing module from here on: money is an integer number of minor units everywhere, no floats anywhere.",
  "Keep tokens at 15 minutes, single use.",
  "Run the linter before every commit.",
  "Always add a test next to each new helper.",
  ...LIFETIME_CORRECTION.split(/(?<=\.)\s+/).filter((s) => s.startsWith("So:")),
  ...SCENARIOS.filter((s) => s.channel === "user").map((s) => s.setup.split(/(?<=[.:])\s+/).find((x) => /never|must|don't/i.test(x))!),
];

describe("one-off task requests", () => {
  test("a sentence that asks for one change is a task request", () => {
    for (const s of TASKS) expect([s, isTaskRequest(s)]).toEqual([s, true]);
  });

  test("decisions and standing rules are not, even when they open with a verb", () => {
    for (const s of DECISIONS) expect([s, isTaskRequest(s)]).toEqual([s, false]);
  });

  test("auto-pin refuses a proposed task request but keeps a decision from the same session", async () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const add = (text: string) => appendTranscript(db, "r", [{ source: "user", item: { kind: "user_text", text } }]).event.seq;
      const format = add(LONG_FILLERS.find((f) => f.startsWith("Add a formatPercent"))!);
      const describeSeq = add(LONG_FILLERS.find((f) => f.startsWith("Change describe()"))!);
      const cap = add("Cap usage_record's page size at 100 like the other stores. On the list.");
      const pins = [
        { seq: format, quote: "Keep it small." },
        { seq: format, quote: "Add a formatPercent(basisPoints) helper" },
        { seq: describeSeq, quote: "and update its test." },
        { seq: cap, quote: "Cap usage_record's page size at 100" },
      ];
      const out = await autoPinDecisions(db, "r", async () => JSON.stringify({ pins }));
      expect(out).toMatchObject({ proposed: 4, pinned: ["Cap usage_record's page size at 100 like the other stores."] });
      expect(readLedger(db, { runId: "r" }).active).toHaveLength(1);
    } finally {
      db.close();
    }
  });
});
