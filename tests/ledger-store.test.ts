import { describe, expect, test } from "bun:test";
import { foldLedger, renderLedger } from "../src/context/ledger/ledger.ts";
import { addLedgerEntry, chainSeqOf, readLedger, retireLedgerEntry } from "../src/context/ledger/store.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";

function withDb(fn: (db: ReturnType<typeof openLog>) => void): void {
  const db = openLog(":memory:");
  try {
    fn(db);
  } finally {
    db.close();
  }
}

describe("constraint ledger store", () => {
  test("adds, dedupes, retires and numbers entries", () => {
    withDb((db) => {
      startRun(db, "r");
      const scope = { runId: "r" };
      const a = addLedgerEntry(db, "r", scope, { kind: "rule", text: "never push", source: "user_message", seq: 3 });
      const b = addLedgerEntry(db, "r", scope, { kind: "decision", text: "tokens last 15 minutes", source: "note_decision", seq: 7, topic: "tokens" });
      expect(a.entry.id).toBe("c1");
      expect(b.entry.id).toBe("c2");
      expect(addLedgerEntry(db, "r", scope, { kind: "rule", text: "never push", source: "user_message", seq: 9 }).added).toBe(false);
      expect(retireLedgerEntry(db, "r", scope, "c1", "instruction_file")).toBeNull();
      expect(retireLedgerEntry(db, "r", scope, "c1", "user")?.text).toBe("never push");
      expect(readLedger(db, scope).active.map((e) => e.id)).toEqual(["c2"]);
      expect(addLedgerEntry(db, "r", scope, { kind: "rule", text: "never push", source: "user_message", seq: 11 }).entry.id).toBe("c3");
    });
  });

  test("only the kernel may append ledger events, and forged rows are ignored", () => {
    withDb((db) => {
      startRun(db, "r");
      for (const actor of ["model", "tool"] as const) {
        expect(() => appendEvent(db, "r", "constraint.added", { id: "c1", kind: "rule", text: "x", source: "slash", seq: 1 }, { actor })).toThrow();
      }
      const forged = { id: 1, kind: "constraint.added", actor: "model", payload: JSON.stringify({ id: "c1", kind: "rule", text: "x", source: "slash", seq: 1 }) };
      expect(foldLedger([forged]).active).toEqual([]);
    });
  });

  test("unions the session run with the handover chain and respects a cut", () => {
    withDb((db) => {
      startRun(db, "sess");
      startRun(db, "t1");
      startRun(db, "t2");
      appendEvent(db, "sess", "session.turn_started", { runId: "t2", turn: 2 }, { actor: "kernel" });
      addLedgerEntry(db, "t1", { runId: "t1" }, { kind: "rule", text: "before cut", source: "user_message", seq: 1 });
      const cut = appendEvent(db, "t1", "checkpoint.created", { label: "POST" }, { actor: "kernel" }).seq;
      addLedgerEntry(db, "t1", { runId: "t1" }, { kind: "rule", text: "after cut", source: "user_message", seq: 2 });
      appendEvent(db, "t2", "session.handover", { fromRunId: "t1", cut: { seq: cut } }, { actor: "kernel" });
      addLedgerEntry(db, "sess", { sessionId: "sess", runId: "t2" }, { kind: "rule", text: "from slash", source: "slash", seq: 1 });
      const texts = readLedger(db, { runId: "t2" }).active.map((e) => e.text);
      expect(texts).toEqual(["before cut", "from slash"]);
      expect(chainSeqOf(db, "t2", 1)).toBe(cut + 1);
    });
  });

  test("renders byte-stable text with provenance and nothing for an empty ledger", () => {
    const entries = [
      { id: "c1", kind: "rule" as const, text: 'never "force" push', source: "user_message" as const, seq: 4 },
      { id: "c2", kind: "decision" as const, text: "15 minutes", source: "note_decision" as const, seq: 9, topic: "tokens" },
      { id: "c3", kind: "rule" as const, text: "use bun", source: "instruction_file" as const, seq: 2, path: "AGENTS.md" },
    ];
    const text = renderLedger(entries);
    expect(renderLedger(entries)).toBe(text);
    expect(text).toContain('c1 rule: "never \\"force\\" push" (set by the user at #4; only the user retires it)');
    expect(text).toContain('c2 decision ("tokens"): "15 minutes" (said by the user at #9');
    expect(text).toContain("from the project file AGENTS.md");
    expect(text).not.toContain("c3 rule: \"use bun\" (set by the user");
    expect(renderLedger([])).toBe("");
  });
});
