import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { dropAuthorityOffPath } from "../src/daemon/sessions/rewind-authority.ts";

type Db = ReturnType<typeof openLog>;

function turn(db: Db, sessionId: string, n: number, runId: string) {
  startRun(db, runId);
  appendEvent(db, sessionId, "session.turn_started", { runId, turn: n }, { actor: "kernel" });
  db.exec(`INSERT OR IGNORE INTO proj_session_runs(run_id, turn_run_id, turn) VALUES ('${sessionId}', '${runId}', ${n})`);
}

function answer(db: Db, runId: string, askId: string) {
  appendEvent(db, runId, "approval.answered", { askId, decision: "session", provenance: {} }, { actor: "user" });
}

describe("m5 rt3 #188: rewind authority is scoped to the session", () => {
  test("a newer same-askId answer from another session does not drop local authority", () => {
    const db = openLog(":memory:");
    try {
      const askX = "p" + ["99", "991"].join("");
      startRun(db, "sesA");
      turn(db, "sesA", 1, "tA1");
      answer(db, "tA1", askX);
      startRun(db, "sesB");
      turn(db, "sesB", 1, "uB1");
      answer(db, "uB1", askX);
      const session = {
        sessionAllows: new Map([["k", { askId: askX, clientId: null, kind: null, channel: "pipe", human: true }]]),
        sessionGrants: [],
        grantAsks: new Map(),
      };
      const solo = openLog(":memory:");
      try {
        startRun(solo, "sesA");
        turn(solo, "sesA", 1, "tA1");
        answer(solo, "tA1", askX);
        const s2 = {
          sessionAllows: new Map([["k", { askId: askX, clientId: null, kind: null, channel: "pipe", human: true }]]),
          sessionGrants: [],
          grantAsks: new Map(),
        };
        dropAuthorityOffPath(solo, "sesA", s2 as never);
        expect(s2.sessionAllows.size).toBe(1);
      } finally {
        solo.close();
      }
      dropAuthorityOffPath(db, "sesA", session as never);
      expect(session.sessionAllows.size).toBe(1);
    } finally {
      db.close();
    }
  });

});
