import { describe, expect, test } from "bun:test";
import { addLedgerEntry, proposeLedgerEntry } from "../src/context/ledger/store.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import type { SqlDb } from "../src/core/sqlite.ts";
import { ledgerConfirm, ledgerList, ledgerRemove } from "../src/daemon/sessions/ledger-methods.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { REGISTRY } from "../src/protocol/registry.ts";

function withSession(fn: (deps: SessionDeps, sid: string, turnRun: string, db: SqlDb) => void): void {
  const db = openLog(":memory:");
  try {
    const sessions = new SessionStore(db);
    const sid = sessions.create({ projectRoot: "/work/proj", mode: "build" }).sessionId;
    const turnRun = sessions.beginTurn(sid).runId;
    startRun(db, turnRun);
    fn({ db, sessions, stateDir: "/unused" } as unknown as SessionDeps, sid, turnRun, db);
  } finally {
    db.close();
  }
}

const rule = { kind: "rule" as const, text: "Never run the e2e suite locally.", seq: 4, path: "README.md" };

describe("ledger.* proposal methods", () => {
  test("list shows the active entry then the proposal with its turn", () => {
    withSession((deps, sid, turnRun, db) => {
      addLedgerEntry(db, turnRun, { runId: turnRun }, { kind: "rule", text: "never push", source: "user_message", seq: 1 });
      const p = proposeLedgerEntry(db, turnRun, { runId: turnRun }, rule)!;
      const out = ledgerList(deps, { sessionId: sid });
      expect(REGISTRY["ledger.list"]!.result!.safeParse(out).success).toBe(true);
      expect(out.entries).toHaveLength(2);
      expect(out.entries[0]!.id).toBe("c1");
      expect(out.entries[1]).toMatchObject({ id: p.id, proposed: true, source: "tool_output", path: "README.md", turn: 1 });
    });
  });

  test("confirm moves the proposal to active as confirmed", () => {
    withSession((deps, sid, turnRun, db) => {
      addLedgerEntry(db, turnRun, { runId: turnRun }, { kind: "rule", text: "never push", source: "user_message", seq: 1 });
      const p = proposeLedgerEntry(db, turnRun, { runId: turnRun }, rule)!;
      const out = ledgerConfirm(deps, { sessionId: sid, id: p.id });
      expect(REGISTRY["ledger.confirm"]!.result!.safeParse(out).success).toBe(true);
      const listed = ledgerList(deps, { sessionId: sid });
      expect(REGISTRY["ledger.list"]!.result!.safeParse(listed).success).toBe(true);
      const entry = listed.entries.find((e) => e.id === p.id)!;
      expect(entry).toMatchObject({ confirmed: true });
      expect("proposed" in entry).toBe(false);
    });
  });

  test("remove dismisses the proposal; a second remove is not found", () => {
    withSession((deps, sid, turnRun, db) => {
      addLedgerEntry(db, turnRun, { runId: turnRun }, { kind: "rule", text: "never push", source: "user_message", seq: 1 });
      const p = proposeLedgerEntry(db, turnRun, { runId: turnRun }, rule)!;
      const out = ledgerRemove(deps, { sessionId: sid, id: p.id });
      expect(REGISTRY["ledger.remove"]!.result!.safeParse(out).success).toBe(true);
      expect(ledgerList(deps, { sessionId: sid }).entries.map((e) => e.id)).toEqual(["c1"]);
      expect(() => ledgerRemove(deps, { sessionId: sid, id: p.id })).toThrow("no pinned entry");
    });
  });
});
