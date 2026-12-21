import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confirmLedgerEntry, proposeLedgerEntry, readLedger } from "../src/context/ledger/store.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { createDispatcher, type DispatcherOptions } from "../src/daemon/dispatch.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

describe("/retire on a confirmed instruction-file rule", () => {
  test("retires a user-confirmed instruction_file rule", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt7-b4-"));
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const db = openLog(":memory:");
    try {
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
      const approveHuman = {
        connectionId: "conn",
        closed: false,
        client: { clientId: "c", name: "c", kind: "human", scopes: ["read", "operate", "approve"], projects: [] },
        channel: "pipe",
        bufferedBytes: () => 0,
        sendNotification: () => {},
        close: () => {},
      } as unknown as ConnectionContext;
      const p = proposeLedgerEntry(db, turnRun, { runId: turnRun }, { kind: "rule", text: "Never run bun test.", seq: 1, path: "AGENTS.md" }, "instruction_file")!;
      expect(confirmLedgerEntry(db, sid, { sessionId: sid, runId: turnRun }, p.id)?.confirmed).toBe(true);
      await dispatcher.handle("prompt", { sessionId: sid, text: `/retire ${p.id}` }, approveHuman);
      expect(readLedger(db, { sessionId: sid, runId: turnRun }).active).toEqual([]);
    } finally {
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
