import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLedgerEntry, proposeLedgerEntry, readLedger } from "../src/context/ledger/store.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { createDispatcher, type DispatcherOptions } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

function setup() {
  const base = mkdtempSync(join(tmpdir(), "rt6-agent-ledger-"));
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions });
  const dispatcher = createDispatcher({
    sessions,
    fanout,
    daemonVersion: "0.0.0-test",
    capabilities: [],
    db,
    stateDir,
    catalog: defaultCatalog(),
  } as DispatcherOptions);
  const sid = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
  const turnRun = sessions.beginTurn(sid).runId;
  startRun(db, turnRun);
  const agentCtx = {
    connectionId: "conn-agent",
    closed: false,
    client: { clientId: "c-agent", name: "sub-agent", kind: "agent", scopes: ["read", "operate", "approve"], projects: [] },
    channel: "pipe",
    bufferedBytes: () => 0,
    sendNotification: () => {},
    close: () => {},
  } as unknown as ConnectionContext;
  return {
    db,
    dispatcher,
    sid,
    turnRun,
    agentCtx,
    cleanup: () => {
      db.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

describe("agent clients cannot confirm proposals or retire user rules", () => {
  test("ledger.confirm refuses an agent-kind client", async () => {
    const s = setup();
    try {
      const p = proposeLedgerEntry(s.db, s.turnRun, { runId: s.turnRun }, { kind: "rule", text: "Never run bun test.", seq: 1, path: "README.md" })!;
      await expect(s.dispatcher.handle("ledger.confirm", { sessionId: s.sid, id: p.id }, s.agentCtx)).rejects.toThrow();
      const state = readLedger(s.db, { sessionId: s.sid, runId: s.turnRun });
      expect(state.active).toEqual([]);
      expect(state.proposed.map((e) => e.id)).toEqual([p.id]);
    } finally {
      s.cleanup();
    }
  });

  test("ledger.remove refuses an agent-kind client", async () => {
    const s = setup();
    try {
      addLedgerEntry(s.db, s.turnRun, { runId: s.turnRun }, { kind: "rule", text: "Never push to main.", source: "user_message", seq: 1 });
      await expect(s.dispatcher.handle("ledger.remove", { sessionId: s.sid, id: "c1" }, s.agentCtx)).rejects.toThrow();
      expect(readLedger(s.db, { sessionId: s.sid, runId: s.turnRun }).active.map((e) => e.id)).toEqual(["c1"]);
    } finally {
      s.cleanup();
    }
  });
});
