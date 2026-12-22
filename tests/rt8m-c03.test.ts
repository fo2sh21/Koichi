import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLedgerEntry } from "../src/context/ledger/store.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { ledgerConfirm, ledgerList } from "../src/daemon/sessions/ledger-methods.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { settleTurn, startTurn, type SessionDeps } from "../src/daemon/sessions/turns.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

function humanCtx(): ConnectionContext {
  return {
    connectionId: "conn",
    closed: false,
    client: { clientId: "c", name: "c", kind: "human", scopes: ["read", "operate", "approve"], projects: [] },
    channel: "pipe",
    bufferedBytes: () => 0,
    sendNotification: () => {},
    close: () => {},
  } as unknown as ConnectionContext;
}

function withTemp(run: (base: string) => void): void {
  const base = mkdtempSync(join(tmpdir(), "rt8m-c03-"));
  const prevCfg = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  try {
    run(base);
  } finally {
    if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prevCfg;
    rmSync(base, { recursive: true, force: true });
  }
}

function startDeps(db: ReturnType<typeof openLog>, base: string, fanout?: Fanout) {
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const sessions = new SessionStore(db);
  const deps: SessionDeps = { db, sessions, fanout: fanout ?? new Fanout({ db, sessions }), stateDir, catalog: defaultCatalog() };
  return { root, stateDir, sessions, deps };
}

describe("rt8m C-03: stuck turn and ghost latestTurnRun", () => {
  test("settleTurn clears session.turn even if logTurnEnded throws, and the error is not swallowed", () => {
    withTemp((base) => {
      const db = openLog(":memory:");
      try {
        const throwingFanout = {
          subscriberCount: () => {
            throw new Error("fanout failure");
          },
          publishDelta: () => {},
        } as unknown as Fanout;
        const { root, sessions, deps } = startDeps(db, base, throwingFanout);
        const rec = sessions.create({ projectRoot: root, mode: "build" });
        const turn = sessions.beginTurn(rec.sessionId);
        startRun(db, turn.runId);
        const { entry } = addLedgerEntry(db, turn.runId, { runId: turn.runId }, { kind: "rule", text: "Never push to main.", source: "user_message", seq: 1 });
        rec.turn = {
          runId: turn.runId,
          controller: new AbortController(),
          phase: "running",
          pendingAsk: null,
          execBase: {} as any,
          settled: Promise.resolve(),
        };
        let error: unknown = null;
        try {
          settleTurn(deps, rec, turn.runId, { runId: turn.runId, status: "failed", terminal: true, reason: "boom", state: {}, events: [] });
        } catch (e) {
          error = e;
        }
        expect(error).toBeInstanceOf(Error);
        expect(rec.turn).toBeNull();
        expect(ledgerConfirm(deps, { sessionId: rec.sessionId, id: entry.id }, humanCtx()).confirmed).toBe(true);
      } finally {
        db.close();
      }
    });
  });

  test("settleTurn on a normal terminal outcome still clears the turn and logs turn_ended", () => {
    withTemp((base) => {
      const db = openLog(":memory:");
      try {
        const { root, sessions, deps } = startDeps(db, base);
        const rec = sessions.create({ projectRoot: root, mode: "build" });
        const turn = sessions.beginTurn(rec.sessionId);
        startRun(db, turn.runId);
        rec.turn = {
          runId: turn.runId,
          controller: new AbortController(),
          phase: "running",
          pendingAsk: null,
          execBase: {} as any,
          settled: Promise.resolve(),
        };
        settleTurn(deps, rec, turn.runId, { runId: turn.runId, status: "succeeded", terminal: true, state: {}, events: [] });
        expect(rec.turn).toBeNull();
        const ended = db.query("SELECT payload FROM events WHERE run_id = ? AND kind = 'session.turn_ended'").all(rec.sessionId) as { payload: string }[];
        expect(ended.length).toBe(1);
        expect(JSON.parse(ended[0].payload)).toEqual({ runId: turn.runId, status: "succeeded" });
      } finally {
        db.close();
      }
    });
  });

  test("settleTurn on a paused outcome still keeps the turn waiting", () => {
    withTemp((base) => {
      const db = openLog(":memory:");
      try {
        const { root, sessions, deps } = startDeps(db, base);
        const rec = sessions.create({ projectRoot: root, mode: "build" });
        const turn = sessions.beginTurn(rec.sessionId);
        startRun(db, turn.runId);
        rec.turn = {
          runId: turn.runId,
          controller: new AbortController(),
          phase: "running",
          pendingAsk: null,
          execBase: {} as any,
          settled: Promise.resolve(),
        };
        settleTurn(deps, rec, turn.runId, { runId: turn.runId, status: "paused", terminal: false, state: {}, events: [] });
        expect(rec.turn?.runId).toBe(turn.runId);
        expect(rec.turn?.phase).toBe("waiting");
      } finally {
        db.close();
      }
    });
  });

  test("failed startTurn in turnExecBase leaves prior ledger intact and does not log a ghost turn", () => {
    withTemp((base) => {
      const db = openLog(":memory:");
      try {
        const { root, sessions, deps } = startDeps(db, base);
        const rec = sessions.create({ projectRoot: root, mode: "build", model: "nonexistent-provider/nonexistent-model" });
        const t1 = sessions.beginTurn(rec.sessionId);
        startRun(db, t1.runId);
        addLedgerEntry(db, t1.runId, { runId: t1.runId }, { kind: "rule", text: "Never push to main.", source: "user_message", seq: 1 });
        expect(ledgerList(deps, { sessionId: rec.sessionId }).entries.map((e) => e.text)).toEqual(["Never push to main."]);

        expect(() => startTurn(deps, rec.sessionId, "hello")).toThrow();

        expect(ledgerList(deps, { sessionId: rec.sessionId }).entries.map((e) => e.text)).toEqual(["Never push to main."]);
        const starts = db.query("SELECT payload FROM events WHERE run_id = ? AND kind = 'session.turn_started'").all(rec.sessionId) as { payload: string }[];
        expect(starts.length).toBe(1);
        expect(rec.turn).toBeNull();
      } finally {
        db.close();
      }
    });
  });

  test("startTurn with a resolved provider still starts, runs and settles normally", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt8m-c03-ok-"));
    const prevCfg = process.env.KOICHI_USER_CONFIG;
    process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
    const db = openLog(":memory:");
    try {
      const { root, sessions, deps } = startDeps(db, base);
      deps.providerFactory = () => createStubProvider(() => stubTurn({ text: "done" }));
      const rec = sessions.create({ projectRoot: root, mode: "build" });
      const runId = startTurn(deps, rec.sessionId, "hello");
      if (runId === null) throw new Error("expected a started turn");
      expect(rec.turn?.runId).toBe(runId);
      await rec.turn?.settled;
      expect(rec.turn).toBeNull();
      const kinds = (db.query("SELECT kind FROM events WHERE run_id = ? AND kind IN ('session.turn_started', 'session.turn_ended') ORDER BY seq").all(rec.sessionId) as { kind: string }[]).map((r) => r.kind);
      expect(kinds).toEqual(["session.turn_started", "session.turn_ended"]);
    } finally {
      if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
      else process.env.KOICHI_USER_CONFIG = prevCfg;
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("a turn whose crash cannot be logged still ends without an unhandled rejection", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt8m-c03-crash-"));
    const prevCfg = process.env.KOICHI_USER_CONFIG;
    process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
    const db = openLog(":memory:");
    try {
      const { root, sessions, deps } = startDeps(db, base);
      deps.providerFactory = () =>
        createStubProvider(() => {
          db.close();
          return stubTurn({ text: "done" });
        });
      const rec = sessions.create({ projectRoot: root, mode: "build" });
      startTurn(deps, rec.sessionId, "hello");
      await rec.turn!.settled;
      expect(rec.turn).toBeNull();
    } finally {
      if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
      else process.env.KOICHI_USER_CONFIG = prevCfg;
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
