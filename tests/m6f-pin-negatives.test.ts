import { describe, expect, test } from "bun:test";
import { FILLERS, LONG_FILLERS } from "../evals/context/rules/scenarios.ts";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { AUTO_PIN_PROMPT, autoPinDecisions, autoPinInput } from "../src/context/ledger/auto-pin.ts";
import { extractUserRules, isImperative } from "../src/context/ledger/extract.ts";
import { readLedger } from "../src/context/ledger/store.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { ledgerRun, turn } from "./ledger-helper.ts";

const JUST_TELL_ME = "Don't change code, just tell me.";
const TASK_REQUESTS = LONG_FILLERS.filter((f) => /^(Add|Change) /.test(f));

describe("m6f a2 pin false positives", () => {
  test("the regex extractor skips the turn-scoped 'just tell me' ask", () => {
    expect(isImperative(JUST_TELL_ME)).toBe(false);
    expect(extractUserRules(JUST_TELL_ME, 5)).toEqual([]);
  });

  test("no a2 filler turn pins anything through the regex path", async () => {
    const { db, rc } = ledgerRun("fillers", { codeGraph: effectiveCodeGraph({ ledger: true }, undefined) });
    for (const text of [...FILLERS, ...LONG_FILLERS]) await turn(rc(), text);
    expect(readLedger(db, { runId: "fillers" }).active).toEqual([]);
  });

  test("auto-pin's verbatim check refuses 'just tell me' even when the model proposes it", async () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const filler = LONG_FILLERS.find((f) => f.includes(JUST_TELL_ME))!;
      const { event } = appendTranscript(db, "r", [{ source: "user", item: { kind: "user_text", text: filler } }]);
      const out = await autoPinDecisions(db, "r", async () => JSON.stringify({ pins: [{ seq: event.seq, quote: JUST_TELL_ME }] }));
      expect(out).toMatchObject({ proposed: 1, pinned: [] });
      expect(readLedger(db, { runId: "r" }).active).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("the auto-pin request tells the model to skip one-off asks and task requests", () => {
    expect(TASK_REQUESTS).toHaveLength(2);
    const prompt = autoPinInput(TASK_REQUESTS.map((text, i) => ({ seq: i + 1, text })));
    expect(prompt.startsWith(AUTO_PIN_PROMPT)).toBe(true);
    expect(AUTO_PIN_PROMPT).toContain(`"don't change code, just tell me"`);
    expect(AUTO_PIN_PROMPT).toContain("Skip task requests");
    expect(AUTO_PIN_PROMPT).toContain(`"Keep it small"`);
    expect(AUTO_PIN_PROMPT).toContain("Pin only what should still hold after that task is done.");
  });
});
