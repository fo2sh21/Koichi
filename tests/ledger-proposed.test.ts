import { describe, expect, test } from "bun:test";
import { renderLedger } from "../src/context/ledger/ledger.ts";
import { addLedgerEntry, confirmLedgerEntry, proposeLedgerEntry, readLedger, retireLedgerEntry } from "../src/context/ledger/store.ts";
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
const rule = { kind: "rule" as const, text: "Never run the e2e suite locally.", seq: 4, path: "README.md" };

describe("rules proposed from tool output", () => {
  test("stay out of the active ledger and its render until confirmed", () => {
    withDb((db) => {
      const p = proposeLedgerEntry(db, "r", scope, rule)!;
      expect(p.source).toBe("tool_output");
      const state = readLedger(db, scope);
      expect(state.active).toEqual([]);
      expect(state.proposed.map((e) => e.id)).toEqual([p.id]);
      expect(renderLedger(state.active)).toBe("");

      expect(confirmLedgerEntry(db, "r", scope, p.id)?.confirmed).toBe(true);
      const after = readLedger(db, scope);
      expect(after.proposed).toEqual([]);
      expect(after.active).toEqual([{ ...p, confirmed: true }]);
      expect(renderLedger(after.active)).toContain("found in README.md and confirmed by the user");
    });
  });

  test("a dismissed proposal is gone and is not proposed again", () => {
    withDb((db) => {
      const p = proposeLedgerEntry(db, "r", scope, rule)!;
      expect(retireLedgerEntry(db, "r", scope, p.id, "user")?.id).toBe(p.id);
      expect(readLedger(db, scope).proposed).toEqual([]);
      expect(proposeLedgerEntry(db, "r", scope, rule)).toBeNull();
    });
  });

  test("dedupes against active entries and ids stay unique", () => {
    withDb((db) => {
      addLedgerEntry(db, "r", scope, { kind: "rule", text: rule.text, source: "user_message", seq: 1 });
      expect(proposeLedgerEntry(db, "r", scope, rule)).toBeNull();
      const p = proposeLedgerEntry(db, "r", scope, { ...rule, text: "Never edit src/generated/ by hand." })!;
      const { entry } = addLedgerEntry(db, "r", scope, { kind: "rule", text: "never push", source: "slash", seq: 5 });
      expect(new Set(["c1", p.id, entry.id]).size).toBe(3);
    });
  });

  test("an instruction-file retire can't drop a proposal", () => {
    withDb((db) => {
      const p = proposeLedgerEntry(db, "r", scope, rule)!;
      expect(retireLedgerEntry(db, "r", scope, p.id, "instruction_file")).toBeNull();
      expect(readLedger(db, scope).proposed).toHaveLength(1);
    });
  });
});
