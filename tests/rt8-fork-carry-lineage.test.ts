import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLedgerEntry, confirmLedgerEntry, readLedger, retireLedgerEntry } from "../src/context/ledger/store.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { forkSession } from "../src/daemon/sessions/fork.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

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

function withFixture(prefix: string, fn: (ctx: { db: ReturnType<typeof openLog>; sessions: SessionStore; root: string; stateDir: string; deps: SessionDeps }) => Promise<void>) {
  return async () => {
    const base = mkdtempSync(join(tmpdir(), prefix));
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const db = openLog(":memory:");
    try {
      const sessions = new SessionStore(db);
      const deps = { db, sessions, stateDir } as unknown as SessionDeps;
      await fn({ db, sessions, root, stateDir, deps });
    } finally {
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  };
}

describe("fork carry follows fork point lineage", () => {
  test("confirmed rule retired on a rewound turn is kept when forking from the new branch", withFixture("rt8-fc-a-", async ({ db, sessions, root, stateDir, deps }) => {
    const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;

    const b1 = sessions.beginTurn(src);
    startRun(db, b1.runId);
    const { entry: c1 } = addLedgerEntry(db, b1.runId, { runId: b1.runId }, { kind: "rule", text: "Never push to main.", source: "user_message", seq: 1 });
    confirmLedgerEntry(db, b1.runId, { runId: b1.runId }, c1.id);
    const cp1 = createCheckpoint(db, b1.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

    const b2 = sessions.beginTurn(src);
    startRun(db, b2.runId);
    appendEvent(db, b2.runId, "session.handover", { fromRunId: b1.runId }, { actor: "kernel" });
    retireLedgerEntry(db, b2.runId, { sessionId: src, runId: b2.runId }, c1.id, "user");

    appendEvent(db, src, "session.rewound", { checkpointId: cp1.checkpointId, runId: b1.runId, cutSeq: cp1.seq, restoredPaths: [], mode: "conversation" }, { actor: "kernel" });

    const b3 = sessions.beginTurn(src);
    startRun(db, b3.runId);
    appendEvent(db, b3.runId, "session.handover", { fromRunId: b1.runId, cut: { seq: cp1.seq } }, { actor: "kernel" });
    const cp3 = createCheckpoint(db, b3.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

    const out = (await forkSession(deps, humanCtx(), { sessionId: src, checkpointId: String(cp3.checkpointId), mode: "conversation" })) as { session: { sessionId: string } };
    const f1 = sessions.beginTurn(out.session.sessionId);
    startRun(db, f1.runId);
    appendEvent(db, f1.runId, "session.handover", { fromRunId: b3.runId, cut: { seq: cp3.seq } }, { actor: "kernel" });

    const forkState = readLedger(db, { sessionId: out.session.sessionId, runId: f1.runId });
    expect(forkState.active.map((e) => ({ id: e.id, text: e.text, confirmed: e.confirmed }))).toEqual([
      { id: c1.id, text: "Never push to main.", confirmed: true },
    ]);
  }));

  test("rule added only on a rewound turn is not resurrected when forking from the new branch", withFixture("rt8-fc-b-", async ({ db, sessions, root, stateDir, deps }) => {
    const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;

    const b1 = sessions.beginTurn(src);
    startRun(db, b1.runId);
    const cp1 = createCheckpoint(db, b1.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

    const b2 = sessions.beginTurn(src);
    startRun(db, b2.runId);
    appendEvent(db, b2.runId, "session.handover", { fromRunId: b1.runId }, { actor: "kernel" });
    addLedgerEntry(db, b2.runId, { runId: b2.runId }, { kind: "rule", text: "Never touch prod.", source: "user_message", seq: 1 });

    appendEvent(db, src, "session.rewound", { checkpointId: cp1.checkpointId, runId: b1.runId, cutSeq: cp1.seq, restoredPaths: [], mode: "conversation" }, { actor: "kernel" });
    const b3 = sessions.beginTurn(src);
    startRun(db, b3.runId);
    appendEvent(db, b3.runId, "session.handover", { fromRunId: b1.runId, cut: { seq: cp1.seq } }, { actor: "kernel" });
    const cp3 = createCheckpoint(db, b3.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

    const out = (await forkSession(deps, humanCtx(), { sessionId: src, checkpointId: String(cp3.checkpointId), mode: "conversation" })) as { session: { sessionId: string } };
    const f1 = sessions.beginTurn(out.session.sessionId);
    startRun(db, f1.runId);
    appendEvent(db, f1.runId, "session.handover", { fromRunId: b3.runId, cut: { seq: cp3.seq } }, { actor: "kernel" });

    expect(readLedger(db, { sessionId: out.session.sessionId, runId: f1.runId }).active).toEqual([]);
  }));

  test("post-fork quote on another branch with a small chain-relative seq is ignored", withFixture("rt8-fc-q-", async ({ db, sessions, root, stateDir, deps }) => {
    const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;

    const b1 = sessions.beginTurn(src);
    startRun(db, b1.runId);
    const cp1 = createCheckpoint(db, b1.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

    // Create active branch first and take cp3 before the abandoned branch adds its quote (so abandoned event.id > cp3.event_id).
    const b3 = sessions.beginTurn(src);
    startRun(db, b3.runId);
    appendEvent(db, b3.runId, "session.handover", { fromRunId: b1.runId, cut: { seq: cp1.seq } }, { actor: "kernel" });
    appendTranscript(db, b3.runId, [{ source: "user", item: { kind: "user_text", text: "Keep going." } }]);
    const cp3 = createCheckpoint(db, b3.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

    // Separate branch off cp1 adds a note_decision with seq: 0 (<= cp3's chainSeq) after cp3.event_id.
    const b2 = sessions.beginTurn(src);
    startRun(db, b2.runId);
    appendEvent(db, b2.runId, "session.handover", { fromRunId: b1.runId, cut: { seq: cp1.seq } }, { actor: "kernel" });
    addLedgerEntry(db, b2.runId, { runId: b2.runId }, { kind: "decision", text: "Use tabs.", source: "note_decision", seq: 0 });

    const out = (await forkSession(deps, humanCtx(), { sessionId: src, checkpointId: String(cp3.checkpointId), mode: "conversation" })) as { session: { sessionId: string } };
    const f1 = sessions.beginTurn(out.session.sessionId);
    startRun(db, f1.runId);
    appendEvent(db, f1.runId, "session.handover", { fromRunId: b3.runId, cut: { seq: cp3.seq } }, { actor: "kernel" });

    expect(readLedger(db, { sessionId: out.session.sessionId, runId: f1.runId }).active).toEqual([]);
  }));

  test("id collisions between abandoned and active branches do not cross-retire or leave phantom retires", withFixture("rt8-fc-id-", async ({ db, sessions, root, stateDir, deps }) => {
    const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;

    const b1 = sessions.beginTurn(src);
    startRun(db, b1.runId);
    addLedgerEntry(db, b1.runId, { runId: b1.runId }, { kind: "rule", text: "Base rule.", source: "user_message", seq: 1 });
    const cp1 = createCheckpoint(db, b1.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

    // Abandoned branch adds c2 and retires c2.
    const b2 = sessions.beginTurn(src);
    startRun(db, b2.runId);
    appendEvent(db, b2.runId, "session.handover", { fromRunId: b1.runId }, { actor: "kernel" });
    const { entry: ab2 } = addLedgerEntry(db, b2.runId, { runId: b2.runId }, { kind: "rule", text: "Abandoned c2.", source: "user_message", seq: 1 });
    expect(ab2.id).toBe("c2");
    retireLedgerEntry(db, b2.runId, { sessionId: src, runId: b2.runId }, "c2", "user");

    appendEvent(db, src, "session.rewound", { checkpointId: cp1.checkpointId, runId: b1.runId, cutSeq: cp1.seq, restoredPaths: [], mode: "conversation" }, { actor: "kernel" });

    // Active branch adds its own c2 and keeps it active.
    const b3 = sessions.beginTurn(src);
    startRun(db, b3.runId);
    appendEvent(db, b3.runId, "session.handover", { fromRunId: b1.runId, cut: { seq: cp1.seq } }, { actor: "kernel" });
    const { entry: act2 } = addLedgerEntry(db, b3.runId, { runId: b3.runId }, { kind: "rule", text: "Active c2.", source: "user_message", seq: 1 });
    expect(act2.id).toBe("c2");
    const cp3 = createCheckpoint(db, b3.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

    const out = (await forkSession(deps, humanCtx(), { sessionId: src, checkpointId: String(cp3.checkpointId), mode: "conversation" })) as { session: { sessionId: string } };
    const f1 = sessions.beginTurn(out.session.sessionId);
    startRun(db, f1.runId);
    appendEvent(db, f1.runId, "session.handover", { fromRunId: b3.runId, cut: { seq: cp3.seq } }, { actor: "kernel" });

    const active = readLedger(db, { sessionId: out.session.sessionId, runId: f1.runId }).active;
    expect(active.map((e) => [e.id, e.text])).toEqual([["c1", "Base rule."], ["c2", "Active c2."]]);
    const retired = db.query("SELECT id FROM events WHERE run_id = ? AND kind = 'constraint.retired'").all(out.session.sessionId);
    expect(retired).toEqual([]);
  }));

  test("forking from a checkpoint on an abandoned branch uses that branch's lineage", withFixture("rt8-fc-ab-", async ({ db, sessions, root, stateDir, deps }) => {
    const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;

    const b1 = sessions.beginTurn(src);
    startRun(db, b1.runId);
    addLedgerEntry(db, b1.runId, { runId: b1.runId }, { kind: "rule", text: "Shared rule.", source: "user_message", seq: 1 });
    const cp1 = createCheckpoint(db, b1.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

    // Branch 2 (later abandoned) adds its own rule and takes cp2.
    const b2 = sessions.beginTurn(src);
    startRun(db, b2.runId);
    appendEvent(db, b2.runId, "session.handover", { fromRunId: b1.runId }, { actor: "kernel" });
    addLedgerEntry(db, b2.runId, { runId: b2.runId }, { kind: "rule", text: "Branch 2 rule.", source: "user_message", seq: 1 });
    const cp2 = createCheckpoint(db, b2.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

    // Rewind to cp1 and run branch 3 (active) adding a different rule.
    appendEvent(db, src, "session.rewound", { checkpointId: cp1.checkpointId, runId: b1.runId, cutSeq: cp1.seq, restoredPaths: [], mode: "conversation" }, { actor: "kernel" });
    const b3 = sessions.beginTurn(src);
    startRun(db, b3.runId);
    appendEvent(db, b3.runId, "session.handover", { fromRunId: b1.runId, cut: { seq: cp1.seq } }, { actor: "kernel" });
    addLedgerEntry(db, b3.runId, { runId: b3.runId }, { kind: "rule", text: "Branch 3 rule.", source: "user_message", seq: 1 });

    // Fork from cp2 on the abandoned branch: must carry branch 2's rule and not branch 3's.
    const out = (await forkSession(deps, humanCtx(), { sessionId: src, checkpointId: String(cp2.checkpointId), mode: "conversation" })) as { session: { sessionId: string } };
    const f1 = sessions.beginTurn(out.session.sessionId);
    startRun(db, f1.runId);
    appendEvent(db, f1.runId, "session.handover", { fromRunId: b2.runId, cut: { seq: cp2.seq } }, { actor: "kernel" });

    expect(readLedger(db, { sessionId: out.session.sessionId, runId: f1.runId }).active.map((e) => e.text)).toEqual([
      "Shared rule.",
      "Branch 2 rule.",
    ]);
  }));

  test("post-fork note_decision on a descendant run still carries when quoting a pre-fork message", withFixture("rt8-fc-desc-", async ({ db, sessions, root, stateDir, deps }) => {
    const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;

    const b1 = sessions.beginTurn(src);
    startRun(db, b1.runId);
    const said = appendTranscript(db, b1.runId, [{ source: "user", item: { kind: "user_text", text: "Use strict mode." } }]).event.seq;
    const cp1 = createCheckpoint(db, b1.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

    const b2 = sessions.beginTurn(src);
    startRun(db, b2.runId);
    appendEvent(db, b2.runId, "session.handover", { fromRunId: b1.runId }, { actor: "kernel" });
    addLedgerEntry(db, b2.runId, { runId: b2.runId }, { kind: "decision", text: "Use strict mode.", source: "note_decision", seq: said });

    const out = (await forkSession(deps, humanCtx(), { sessionId: src, checkpointId: String(cp1.checkpointId), mode: "conversation" })) as { session: { sessionId: string } };
    const f1 = sessions.beginTurn(out.session.sessionId);
    startRun(db, f1.runId);
    appendEvent(db, f1.runId, "session.handover", { fromRunId: b1.runId, cut: { seq: cp1.seq } }, { actor: "kernel" });

    expect(readLedger(db, { sessionId: out.session.sessionId, runId: f1.runId }).active.map((e) => e.text)).toEqual(["Use strict mode."]);
  }));
});
