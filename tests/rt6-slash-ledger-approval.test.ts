import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLedgerEntry, readLedger } from "../src/context/ledger/store.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { createDispatcher, type DispatcherOptions } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

function setup() {
  const base = mkdtempSync(join(tmpdir(), "rt6-slash-ledger-"));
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
  const ctxFor = (kind: "human" | "agent", scopes: string[]) =>
    ({
      connectionId: "conn",
      closed: false,
      client: { clientId: "c", name: "c", kind, scopes, projects: [] },
      channel: "pipe",
      bufferedBytes: () => 0,
      sendNotification: () => {},
      close: () => {},
    }) as unknown as ConnectionContext;
  return {
    db,
    dispatcher,
    sid,
    turnRun,
    operateOnlyCtx: ctxFor("human", ["read", "operate"]),
    approveHumanCtx: ctxFor("human", ["read", "operate", "approve"]),
    approveAgentCtx: ctxFor("agent", ["read", "operate", "approve"]),
    cleanup: () => {
      db.close();
      rmSync(base, { recursive: true, force: true });
    },
  };
}

describe("prompt ledger slash commands require approve scope and human provenance", () => {
  test("operate-only client cannot retire via /retire", async () => {
    const s = setup();
    try {
      addLedgerEntry(s.db, s.turnRun, { runId: s.turnRun }, { kind: "rule", text: "Never push to main.", source: "user_message", seq: 1 });
      await expect(s.dispatcher.handle("prompt", { sessionId: s.sid, text: "/retire c1" }, s.operateOnlyCtx)).rejects.toThrow();
      expect(readLedger(s.db, { sessionId: s.sid, runId: s.turnRun }).active.map((e) => e.id)).toEqual(["c1"]);
    } finally {
      s.cleanup();
    }
  });

  test("operate-only client cannot pin via /rule or /decide", async () => {
    const s = setup();
    try {
      await expect(s.dispatcher.handle("prompt", { sessionId: s.sid, text: "/rule never run bun test" }, s.operateOnlyCtx)).rejects.toThrow();
      await expect(s.dispatcher.handle("prompt", { sessionId: s.sid, text: "/decide use sqlite" }, s.operateOnlyCtx)).rejects.toThrow();
      expect(readLedger(s.db, { sessionId: s.sid, runId: s.turnRun }).active).toEqual([]);
    } finally {
      s.cleanup();
    }
  });

  test("agent-kind client with approve scope cannot use /rule or /retire", async () => {
    const s = setup();
    try {
      addLedgerEntry(s.db, s.turnRun, { runId: s.turnRun }, { kind: "rule", text: "Never push to main.", source: "user_message", seq: 1 });
      await expect(s.dispatcher.handle("prompt", { sessionId: s.sid, text: "/rule never run bun test" }, s.approveAgentCtx)).rejects.toThrow();
      await expect(s.dispatcher.handle("prompt", { sessionId: s.sid, text: "/retire c1" }, s.approveAgentCtx)).rejects.toThrow();
      expect(readLedger(s.db, { sessionId: s.sid, runId: s.turnRun }).active.map((e) => e.id)).toEqual(["c1"]);
    } finally {
      s.cleanup();
    }
  });

  test("/retire refuses instruction_file entries", async () => {
    const s = setup();
    try {
      addLedgerEntry(s.db, s.turnRun, { runId: s.turnRun }, { kind: "rule", text: "Never edit generated files.", source: "instruction_file", seq: 1, path: "AGENTS.md" });
      await expect(s.dispatcher.handle("prompt", { sessionId: s.sid, text: "/retire c1" }, s.approveHumanCtx)).rejects.toThrow("edit that file");
      expect(readLedger(s.db, { sessionId: s.sid, runId: s.turnRun }).active.map((e) => e.id)).toEqual(["c1"]);
    } finally {
      s.cleanup();
    }
  });
});
