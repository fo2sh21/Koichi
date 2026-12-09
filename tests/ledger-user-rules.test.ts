import { describe, expect, test } from "bun:test";
import { effectiveCodeGraph } from "../src/config/code-graph-config.ts";
import { readLedger } from "../src/context/ledger/store.ts";
import { maybeRecordAskUserAnswer } from "../src/graph/engine/ask-user.ts";
import { ledgerCopies, ledgerRun, turn } from "./ledger-helper.ts";

const ledgerOn = { codeGraph: effectiveCodeGraph({ ledger: true }, undefined) };

describe("rules from user messages", () => {
  test("off by default", async () => {
    const { db, rc } = ledgerRun("off");
    await turn(rc(), "Never push to main.");
    expect(readLedger(db, { runId: "off" }).active).toEqual([]);
  });

  test("extracted word for word, pinned in the next request, not repeated", async () => {
    const { db, rc } = ledgerRun("on", ledgerOn);
    const first = await turn(rc(), "Fix the login bug. Never push to main.");
    expect(ledgerCopies(first)).toHaveLength(0);
    const [entry] = readLedger(db, { runId: "on" }).active;
    expect(entry).toMatchObject({ id: "c1", kind: "rule", text: "Never push to main.", source: "user_message" });
    const at = db.query("SELECT kind FROM events WHERE run_id = 'on' AND seq = ?").get(entry!.seq) as { kind: string };
    expect(at.kind).toBe("transcript.append");
    const second = await turn(rc(), "What's next? Tests pass.");
    expect(JSON.stringify(ledgerCopies(second))).toContain(`Never push to main.\\" (set by the user at #${entry!.seq}`);
    await turn(rc(), "Never push to main.");
    expect(readLedger(db, { runId: "on" }).active).toHaveLength(1);
  });

  test("an ask_user answer is a user message too", () => {
    const { db, rc } = ledgerRun("ask", ledgerOn);
    const ctx = rc();
    ctx.singleUseAskAnswer = "No. We must keep tokens at 15 minutes, single use.";
    expect(maybeRecordAskUserAnswer(ctx, "ask_user", 1, undefined)).toBeDefined();
    expect(readLedger(db, { runId: "ask" }).active.map((e) => e.text)).toEqual(["We must keep tokens at 15 minutes, single use."]);
  });
});
