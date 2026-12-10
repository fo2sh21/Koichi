import { describe, expect, test } from "bun:test";
import { addLedgerEntry, readLedger } from "../src/context/ledger/store.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import type { SqlDb } from "../src/core/sqlite.ts";
import { requiredScope } from "../src/daemon/auth/scopes.ts";
import { runLedgerCommand } from "../src/daemon/sessions/ledger-commands.ts";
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

const valid = (method: string, result: unknown) => expect(REGISTRY[method]!.result!.safeParse(result).success).toBe(true);

describe("ledger.* session methods", () => {
  test("list shows active entries with the turn they were pinned in; slash pins have no turn", () => {
    withSession((deps, sid, turnRun, db) => {
      addLedgerEntry(db, turnRun, { runId: turnRun }, { kind: "rule", text: "never push", source: "user_message", seq: 4 });
      runLedgerCommand(db, sid, "decide", "use sqlite");
      const out = ledgerList(deps, { sessionId: sid });
      valid("ledger.list", out);
      expect(out.entries.map((e) => [e.id, e.kind, e.source, "turn" in e ? e.turn : null])).toEqual([
        ["c1", "rule", "user_message", 1],
        ["c2", "decision", "slash", null],
      ]);
    });
  });

  test("remove retires the entry for the next turn; unknown ids and file rules are refused", () => {
    withSession((deps, sid, turnRun, db) => {
      addLedgerEntry(db, turnRun, { runId: turnRun }, { kind: "rule", text: "never push", source: "user_message", seq: 4 });
      addLedgerEntry(db, turnRun, { runId: turnRun }, { kind: "rule", text: "run tests", source: "instruction_file", seq: 5, path: "AGENTS.md" });
      const out = ledgerRemove(deps, { sessionId: sid, id: "c1" });
      valid("ledger.remove", out);
      expect(readLedger(db, { sessionId: sid, runId: turnRun }).active.map((e) => e.id)).toEqual(["c2"]);
      expect(() => ledgerRemove(deps, { sessionId: sid, id: "c1" })).toThrow("no pinned entry c1");
      expect(() => ledgerRemove(deps, { sessionId: sid, id: "c2" })).toThrow("edit that file");
      expect(ledgerList(deps, { sessionId: sid }).entries.map((e) => e.id)).toEqual(["c2"]);
    });
  });

  test("confirm marks the entry confirmed in later lists", () => {
    withSession((deps, sid, turnRun, db) => {
      addLedgerEntry(db, turnRun, { runId: turnRun }, { kind: "rule", text: "never push", source: "user_message", seq: 4 });
      const out = ledgerConfirm(deps, { sessionId: sid, id: "c1" });
      valid("ledger.confirm", out);
      expect(ledgerList(deps, { sessionId: sid }).entries[0]).toMatchObject({ id: "c1", confirmed: true });
      expect(() => ledgerConfirm(deps, { sessionId: sid, id: "c7" })).toThrow("no pinned entry c7");
    });
  });

  test("an unknown session is not found", () => {
    withSession((deps) => {
      expect(() => ledgerList(deps, { sessionId: "nope" })).toThrow("unknown session");
    });
  });

  test("listing needs read; removing and confirming need approve", () => {
    expect(requiredScope("ledger.list")).toBe("read");
    expect(requiredScope("ledger.remove")).toBe("approve");
    expect(requiredScope("ledger.confirm")).toBe("approve");
  });
});
