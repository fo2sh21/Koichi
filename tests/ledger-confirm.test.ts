import { describe, expect, test } from "bun:test";
import { foldLedger, renderEntry } from "../src/context/ledger/ledger.ts";
import { addLedgerEntry, confirmLedgerEntry, readLedger, retireLedgerEntry } from "../src/context/ledger/store.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import type { SqlDb } from "../src/core/sqlite.ts";

function withDb(fn: (db: SqlDb) => void): void {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    fn(db);
  } finally {
    db.close();
  }
}

const scope = { runId: "r", sessionId: "r" };

describe("confirming a ledger entry", () => {
  test("marks only that entry, once, and leaves the pinned text as it was", () => {
    withDb((db) => {
      addLedgerEntry(db, "r", scope, { kind: "rule", text: "never push", source: "user_message", seq: 3 });
      addLedgerEntry(db, "r", scope, { kind: "decision", text: "use sqlite", source: "note_decision", seq: 4 });
      const before = renderEntry(readLedger(db, scope).active[0]!);
      expect(confirmLedgerEntry(db, "r", scope, "c1")?.confirmed).toBe(true);
      expect(confirmLedgerEntry(db, "r", scope, "c1")?.confirmed).toBe(true);
      const events = db.query("SELECT COUNT(*) AS n FROM events WHERE kind = 'constraint.confirmed'").get() as { n: number };
      expect(events.n).toBe(1);
      const active = readLedger(db, scope).active;
      expect(active.map((e) => [e.id, e.confirmed === true])).toEqual([["c1", true], ["c2", false]]);
      expect("confirmed" in active[1]!).toBe(false);
      expect(renderEntry(active[0]!)).toBe(before);
    });
  });

  test("an unknown or retired id is not confirmed", () => {
    withDb((db) => {
      addLedgerEntry(db, "r", scope, { kind: "rule", text: "never push", source: "user_message", seq: 3 });
      expect(confirmLedgerEntry(db, "r", scope, "c9")).toBeNull();
      retireLedgerEntry(db, "r", scope, "c1", "user");
      expect(confirmLedgerEntry(db, "r", scope, "c1")).toBeNull();
      expect(readLedger(db, scope).active).toEqual([]);
    });
  });

  test("a confirmed entry can still be retired", () => {
    withDb((db) => {
      addLedgerEntry(db, "r", scope, { kind: "rule", text: "never push", source: "user_message", seq: 3 });
      confirmLedgerEntry(db, "r", scope, "c1");
      expect(retireLedgerEntry(db, "r", scope, "c1", "user")?.id).toBe("c1");
      expect(readLedger(db, scope).active).toEqual([]);
    });
  });

  test("a re-appended entry keeps its confirmed flag, as a fork carries it; forged confirmations are ignored", () => {
    const added = (id: number, payload: object) => ({ id, kind: "constraint.added", actor: "kernel", payload: JSON.stringify(payload) });
    const carried = foldLedger([added(1, { id: "c1", kind: "rule", text: "x", source: "slash", seq: 1, confirmed: true })]);
    expect(carried.active[0]?.confirmed).toBe(true);
    const forged = foldLedger([
      added(1, { id: "c1", kind: "rule", text: "x", source: "slash", seq: 1 }),
      { id: 2, kind: "constraint.confirmed", actor: "model", payload: JSON.stringify({ id: "c1", by: "user" }) },
    ]);
    expect(forged.active[0]?.confirmed).toBeUndefined();
  });
});
