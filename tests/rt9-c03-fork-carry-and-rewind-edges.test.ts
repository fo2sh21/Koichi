import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLedgerEntry, confirmLedgerEntry, readLedger, retireLedgerEntry } from "../src/context/ledger/store.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { forkSession } from "../src/daemon/sessions/fork.ts";
import { ledgerConfirm, ledgerList, ledgerRemove } from "../src/daemon/sessions/ledger-methods.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function humanCtx(): ConnectionContext {
  return {
    connectionId: "c1",
    closed: false,
    client: { clientId: "cli-1", name: "t", kind: "human", scopes: ["read", "operate", "approve"], projects: [] },
    channel: "pipe",
    bufferedBytes: () => 0,
    sendNotification: () => {},
    close: () => {},
  } as unknown as ConnectionContext;
}

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "rt9-c03-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions });
  const deps: SessionDeps = { db, sessions, fanout, stateDir, catalog: defaultCatalog() };
  return { db, sessions, deps, root, stateDir };
}

describe("rt9 C-03: #369 fork-carry and #387 rewind/branch edge cases", () => {
  test("fork carry does not resurrect a note_decision rule added only on a rewound/abandoned turn", async () => {
    const { db, sessions, deps, root, stateDir } = fixture();
    try {
      const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;

      const b1 = sessions.beginTurn(src);
      startRun(db, b1.runId);
      const userEv = appendTranscript(db, b1.runId, [
        { source: "user", item: { kind: "user_text", text: "Prefer bun over node for scripts." } },
      ]);
      const cp1 = createCheckpoint(db, b1.runId, {
        registry: defaultRegistry(),
        label: "PRE_TURN",
        projectRoot: root,
        stateDir,
      });

      const b2a = sessions.beginTurn(src);
      startRun(db, b2a.runId);
      appendEvent(db, b2a.runId, "session.handover", { fromRunId: b1.runId }, { actor: "kernel" });
      addLedgerEntry(
        db,
        b2a.runId,
        { sessionId: src, runId: b2a.runId },
        { kind: "decision", text: "Prefer bun over node for scripts.", source: "note_decision", seq: userEv.event.seq },
      );

      appendEvent(
        db,
        src,
        "session.rewound",
        { checkpointId: cp1.checkpointId, runId: b1.runId, cutSeq: cp1.seq, restoredPaths: [], mode: "conversation" },
        { actor: "kernel" },
      );

      const b2b = sessions.beginTurn(src);
      startRun(db, b2b.runId);
      appendEvent(db, b2b.runId, "session.handover", { fromRunId: b1.runId, cut: { seq: cp1.seq } }, { actor: "kernel" });

      const forked = (await forkSession(deps, humanCtx(), {
        sessionId: src,
        checkpointId: String(cp1.checkpointId),
        mode: "conversation",
      })) as { session: { sessionId: string } };
      const ledger = readLedger(db, { sessionId: forked.session.sessionId });
      expect(ledger.active.map((e) => e.text)).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("rewind -> fork -> rewind preserves exact active branch ledger on the fork", async () => {
    const { db, sessions, deps, root, stateDir } = fixture();
    try {
      const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
      const b1 = sessions.beginTurn(src);
      startRun(db, b1.runId);
      const { entry: c1 } = addLedgerEntry(db, b1.runId, { runId: b1.runId }, { kind: "rule", text: "Never push to main.", source: "user_message", seq: 1 });
      confirmLedgerEntry(db, b1.runId, { runId: b1.runId }, c1.id);
      const cp1 = createCheckpoint(db, b1.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

      const b2 = sessions.beginTurn(src);
      startRun(db, b2.runId);
      appendEvent(db, b2.runId, "session.handover", { fromRunId: b1.runId }, { actor: "kernel" });
      addLedgerEntry(db, b2.runId, { runId: b2.runId }, { kind: "rule", text: "Never delete backups.", source: "user_message", seq: cp1.seq + 5 });
      appendEvent(db, src, "session.rewound", { checkpointId: cp1.checkpointId, runId: b1.runId, cutSeq: cp1.seq, restoredPaths: [], mode: "conversation" }, { actor: "kernel" });

      const f1 = (await forkSession(deps, humanCtx(), { sessionId: src, checkpointId: String(cp1.checkpointId), mode: "conversation" })) as { session: { sessionId: string } };
      expect(ledgerList(deps, { sessionId: f1.session.sessionId }).entries.map((e) => [e.text, e.confirmed])).toEqual([["Never push to main.", true]]);

      const fb1 = sessions.beginTurn(f1.session.sessionId);
      startRun(db, fb1.runId);
      appendEvent(db, fb1.runId, "session.handover", { fromRunId: b1.runId, cut: { seq: cp1.seq } }, { actor: "kernel" });
      addLedgerEntry(db, fb1.runId, { sessionId: f1.session.sessionId, runId: fb1.runId }, { kind: "rule", text: "Use strict TS.", source: "user_message", seq: cp1.seq + 2 });
      const cpF1 = createCheckpoint(db, fb1.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

      const fb2 = sessions.beginTurn(f1.session.sessionId);
      startRun(db, fb2.runId);
      appendEvent(db, fb2.runId, "session.handover", { fromRunId: fb1.runId }, { actor: "kernel" });
      addLedgerEntry(db, fb2.runId, { sessionId: f1.session.sessionId, runId: fb2.runId }, { kind: "rule", text: "Drop all checks.", source: "user_message", seq: cp1.seq + 10 });

      appendEvent(db, f1.session.sessionId, "session.rewound", { checkpointId: cpF1.checkpointId, runId: fb1.runId, cutSeq: cpF1.seq, restoredPaths: [], mode: "conversation" }, { actor: "kernel" });

      expect(ledgerList(deps, { sessionId: f1.session.sessionId }).entries.map((e) => e.text)).toEqual([
        "Never push to main.",
        "Use strict TS.",
      ]);
      expect(() => ledgerRemove(deps, { sessionId: f1.session.sessionId, id: "c3" }, humanCtx())).toThrow();
      expect(ledgerConfirm(deps, { sessionId: f1.session.sessionId, id: "c2" }, humanCtx()).confirmed).toBe(true);
    } finally {
      db.close();
    }
  });

  test("a session that was never rewound still carries its active branch entries, confirmations, and retirements", async () => {
    const { db, sessions, deps, root, stateDir } = fixture();
    try {
      const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
      const b1 = sessions.beginTurn(src);
      startRun(db, b1.runId);
      const said = appendTranscript(db, b1.runId, [
        { source: "user", item: { kind: "user_text", text: "Never push to main. Prefer bun over node. Retire me." } },
      ]).event.seq;
      const { entry: c1 } = addLedgerEntry(db, b1.runId, { runId: b1.runId }, { kind: "rule", text: "Never push to main.", source: "user_message", seq: said });
      const { entry: c2 } = addLedgerEntry(db, b1.runId, { runId: b1.runId }, { kind: "rule", text: "Retire me.", source: "user_message", seq: said });
      confirmLedgerEntry(db, b1.runId, { runId: b1.runId }, c1.id);
      retireLedgerEntry(db, b1.runId, { runId: b1.runId }, c2.id, "user");
      const cp1 = createCheckpoint(db, b1.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

      const b2 = sessions.beginTurn(src);
      startRun(db, b2.runId);
      appendEvent(db, b2.runId, "session.handover", { fromRunId: b1.runId }, { actor: "kernel" });
      addLedgerEntry(db, b2.runId, { runId: b2.runId }, { kind: "decision", text: "Prefer bun over node.", source: "note_decision", seq: said });
      addLedgerEntry(db, b2.runId, { runId: b2.runId }, { kind: "rule", text: "Never deploy on Friday.", source: "user_message", seq: 10_000 });

      const forked = (await forkSession(deps, humanCtx(), {
        sessionId: src,
        checkpointId: String(cp1.checkpointId),
        mode: "conversation",
      })) as { session: { sessionId: string } };
      const ledger = readLedger(db, { sessionId: forked.session.sessionId });
      expect(ledger.active.map((e) => [e.text, e.confirmed === true])).toEqual([
        ["Never push to main.", true],
        ["Prefer bun over node.", false],
      ]);
    } finally {
      db.close();
    }
  });
});
