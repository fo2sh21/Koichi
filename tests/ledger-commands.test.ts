import { describe, expect, test } from "bun:test";
import { readLedger } from "../src/context/ledger/store.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { SLASH_COMMANDS } from "../src/daemon/sessions/commands.ts";
import { runLedgerCommand } from "../src/daemon/sessions/ledger-commands.ts";

describe("ledger slash commands", () => {
  test("/rule, /decide, /rules and /retire act on the session ledger the next turn reads", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "sess");
      startRun(db, "t1");
      appendEvent(db, "sess", "session.turn_started", { runId: "t1", turn: 1 }, { actor: "kernel" });
      expect(runLedgerCommand(db, "sess", "rules", "")).toBe("No pinned rules or decisions.");
      expect(runLedgerCommand(db, "sess", "rule", "never touch evals/context/drift/")).toContain("Pinned c1");
      expect(runLedgerCommand(db, "sess", "decide", "tokens last 15 minutes")).toContain("Pinned c2");
      expect(runLedgerCommand(db, "sess", "rule", "never touch evals/context/drift/")).toContain("Already pinned as c1");
      const listed = runLedgerCommand(db, "sess", "rules", "");
      expect(listed).toContain('c1 rule: "never touch evals/context/drift/" (set by the user with /rule; only the user retires it)');
      expect(listed).toContain('c2 decision: "tokens last 15 minutes" (set by the user with /decide');
      expect(readLedger(db, { runId: "t1" }).active.map((e) => e.id)).toEqual(["c1", "c2"]);
      expect(runLedgerCommand(db, "sess", "retire", "c1")).toBe("Retired c1.");
      expect(readLedger(db, { runId: "t1" }).active.map((e) => e.id)).toEqual(["c2"]);
      expect(() => runLedgerCommand(db, "sess", "retire", "c9")).toThrow("no pinned entry c9");
      expect(() => runLedgerCommand(db, "sess", "rule", "")).toThrow("/rule needs text");
    } finally {
      db.close();
    }
  });

  test("listed as slash commands", () => {
    const names = SLASH_COMMANDS.map((c) => c.name);
    for (const want of ["/rule", "/decide", "/rules", "/retire"]) expect(names).toContain(want);
  });
});
