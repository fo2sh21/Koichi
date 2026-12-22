import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLedgerEntry, confirmLedgerEntry, retireLedgerEntry } from "../src/context/ledger/store.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { runLedgerCommand } from "../src/daemon/sessions/ledger-commands.ts";
import { ledgerConfirm, ledgerList, ledgerRemove } from "../src/daemon/sessions/ledger-methods.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

function withSession(run: (deps: SessionDeps, sid: string, root: string) => void): void {
  const base = mkdtempSync(join(tmpdir(), "rt8m-c07-"));
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const db = openLog(":memory:");
  try {
    const sessions = new SessionStore(db);
    const deps: SessionDeps = { db, sessions, fanout: new Fanout({ db, sessions }), stateDir, catalog: defaultCatalog() };
    const sid = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
    run(deps, sid, root);
  } finally {
    db.close();
    rmSync(base, { recursive: true, force: true });
  }
}

function humanCtx(): ConnectionContext {
  return {
    client: { clientId: "c", name: "c", kind: "human", scopes: ["read", "operate", "approve"], projects: [] },
  } as unknown as ConnectionContext;
}

describe("rt8m C-07: ledger reads the active branch after rewind", () => {
  test("list, slash commands, confirm and remove follow the rewind target instead of an abandoned turn", () => {
    withSession((deps, sid, root) => {
      const b1 = deps.sessions.beginTurn(sid);
      startRun(deps.db, b1.runId);
      const { entry: c1 } = addLedgerEntry(deps.db, b1.runId, { runId: b1.runId }, { kind: "rule", text: "Never push to main.", source: "user_message", seq: 1 });
      confirmLedgerEntry(deps.db, b1.runId, { runId: b1.runId }, c1.id);
      const cp1 = createCheckpoint(deps.db, b1.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir: deps.stateDir });

      const b2 = deps.sessions.beginTurn(sid);
      startRun(deps.db, b2.runId);
      appendEvent(deps.db, b2.runId, "session.handover", { fromRunId: b1.runId }, { actor: "kernel" });
      retireLedgerEntry(deps.db, b2.runId, { sessionId: sid, runId: b2.runId }, c1.id, "user");
      addLedgerEntry(deps.db, b2.runId, { runId: b2.runId }, { kind: "rule", text: "Never touch prod.", source: "user_message", seq: 1 });

      appendEvent(
        deps.db,
        sid,
        "session.rewound",
        { checkpointId: cp1.checkpointId, runId: b1.runId, cutSeq: cp1.seq, restoredPaths: [], mode: "conversation" },
        { actor: "kernel" },
      );

      const listed = ledgerList(deps, { sessionId: sid }).entries;
      expect(listed.map((e) => e.text)).toEqual(["Never push to main."]);
      expect(listed[0]?.turn).toBe(1);
      expect(runLedgerCommand(deps.db, sid, "rules", "")).toContain("Never push to main.");
      expect(runLedgerCommand(deps.db, sid, "rules", "")).not.toContain("Never touch prod.");
      expect(() => ledgerRemove(deps, { sessionId: sid, id: "c2" }, humanCtx())).toThrow("no pinned entry c2");
      expect(ledgerConfirm(deps, { sessionId: sid, id: "c1" }, humanCtx()).confirmed).toBe(true);
      expect(ledgerRemove(deps, { sessionId: sid, id: "c1" }, humanCtx()).id).toBe("c1");
      expect(ledgerList(deps, { sessionId: sid }).entries).toEqual([]);
    });
  });

  test("a checkpoint cut inside the active run hides ledger events after untilSeq", () => {
    withSession((deps, sid, root) => {
      const b1 = deps.sessions.beginTurn(sid);
      startRun(deps.db, b1.runId);
      addLedgerEntry(deps.db, b1.runId, { runId: b1.runId }, { kind: "rule", text: "Keep logs.", source: "user_message", seq: 1 });
      const cp1 = createCheckpoint(deps.db, b1.runId, { registry: defaultRegistry(), label: "MID_TURN", projectRoot: root, stateDir: deps.stateDir });
      addLedgerEntry(deps.db, b1.runId, { runId: b1.runId }, { kind: "rule", text: "Later rule.", source: "user_message", seq: 2 });

      appendEvent(
        deps.db,
        sid,
        "session.rewound",
        { checkpointId: cp1.checkpointId, runId: b1.runId, cutSeq: cp1.seq, restoredPaths: [], mode: "conversation" },
        { actor: "kernel" },
      );

      expect(ledgerList(deps, { sessionId: sid }).entries.map((e) => e.text)).toEqual(["Keep logs."]);
      expect(runLedgerCommand(deps.db, sid, "rules", "")).not.toContain("Later rule.");
      expect(() => ledgerConfirm(deps, { sessionId: sid, id: "c2" }, humanCtx())).toThrow("no pinned entry c2");
      expect(ledgerRemove(deps, { sessionId: sid, id: "c1" }, humanCtx()).id).toBe("c1");
    });
  });
});
