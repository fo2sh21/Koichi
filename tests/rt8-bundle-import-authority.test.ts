import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLedgerEntry, confirmLedgerEntry, proposeLedgerEntry, readLedger, retireLedgerEntry } from "../src/context/ledger/store.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, finishRun, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { sha256Hex } from "../src/core/state-dir.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { forkSession } from "../src/daemon/sessions/fork.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { buildSessionBundle, danglingRefs, type SessionRows } from "../src/runtime/bundle/export.ts";
import { importSessionBundle } from "../src/runtime/bundle/import.ts";
import { readZip, writeZip } from "../src/runtime/bundle/zip.ts";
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

function finishTurn(db: ReturnType<typeof openLog>, runId: string): void {
  setRunStatus(db, runId, "approved", "user");
  setRunStatus(db, runId, "running", "kernel");
  finishRun(db, runId, "run.completed", {}, "succeeded", { actor: "kernel" });
}

function withDirs(prefix: string, fn: (dirs: { srcDb: ReturnType<typeof openLog>; dstDb: ReturnType<typeof openLog>; srcState: string; dstState: string; root: string }) => void | Promise<void>) {
  return async () => {
    const base = mkdtempSync(join(tmpdir(), prefix));
    const srcState = join(base, "src-state");
    const dstState = join(base, "dst-state");
    const root = join(base, "proj");
    mkdirSync(srcState);
    mkdirSync(dstState);
    mkdirSync(root);
    const srcDb = openLog(":memory:");
    const dstDb = openLog(":memory:");
    try {
      await fn({ srcDb, dstDb, srcState, dstState, root });
    } finally {
      srcDb.close();
      dstDb.close();
      rmSync(base, { recursive: true, force: true });
    }
  };
}

function tamperSession(zip: Buffer, mutate: (rows: SessionRows) => void): Buffer {
  const entries = readZip(zip, 16);
  const rows = JSON.parse(entries.get("session.json")!.toString("utf8")) as SessionRows;
  mutate(rows);
  const buf = Buffer.from(JSON.stringify(rows), "utf8");
  const m = JSON.parse(entries.get("bundle.json")!.toString("utf8")) as { files: Record<string, string> };
  m.files["session.json"] = sha256Hex(buf);
  entries.set("session.json", buf);
  entries.set("bundle.json", Buffer.from(JSON.stringify(m), "utf8"));
  return writeZip([...entries].map(([name, data]) => ({ name, data })));
}

describe("bundle import strips foreign confirmation authority", () => {
  test("drops confirmed from constraint.added, voids constraint.confirmed, keeps proposals and retired rules, allows re-confirm", withDirs("rt8-bi-a-", async ({ srcDb, dstDb, srcState, dstState, root }) => {
    const sessions = new SessionStore(srcDb);
    const sid = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
    const t1 = sessions.beginTurn(sid).runId;
    startRun(srcDb, t1);

    // c1: active rule with confirmed: true embedded in constraint.added (as fork carry writes)
    appendEvent(srcDb, t1, "constraint.added", { id: "c1", kind: "rule", text: "Embedded confirmed.", source: "user_message", seq: 1, confirmed: true }, { actor: "kernel" });
    // c2: active rule confirmed via separate constraint.confirmed event
    const { entry: c2 } = addLedgerEntry(srcDb, t1, { runId: t1 }, { kind: "rule", text: "Separate confirmed.", source: "user_message", seq: 2 });
    confirmLedgerEntry(srcDb, t1, { sessionId: sid, runId: t1 }, c2.id);
    // c3: tool_output proposal confirmed via separate constraint.confirmed event
    const c3 = proposeLedgerEntry(srcDb, t1, { sessionId: sid, runId: t1 }, { kind: "rule", text: "Proposed rule.", seq: 3, path: "README.md" })!;
    confirmLedgerEntry(srcDb, t1, { sessionId: sid, runId: t1 }, c3.id);
    // c4: rule confirmed and then retired
    const { entry: c4 } = addLedgerEntry(srcDb, t1, { sessionId: sid, runId: t1 }, { kind: "rule", text: "Retired rule.", source: "user_message", seq: 4 });
    confirmLedgerEntry(srcDb, t1, { sessionId: sid, runId: t1 }, c4.id);
    retireLedgerEntry(srcDb, t1, { sessionId: sid, runId: t1 }, c4.id, "user");

    const cp = createCheckpoint(srcDb, t1, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir: srcState });
    finishTurn(srcDb, t1);

    const { zip } = buildSessionBundle(srcDb, srcState, sid);
    const srcEventCount = (srcDb.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    importSessionBundle(dstDb, dstState, zip, { projectRoot: root });

    // No events deleted; constraint.confirmed events kept as inert by: "import".
    const dstEventCount = (dstDb.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    expect(dstEventCount).toBe(srcEventCount);
    const confirmedRows = dstDb.query("SELECT payload FROM events WHERE kind = 'constraint.confirmed'").all() as { payload: string }[];
    expect(confirmedRows.length).toBe(3);
    for (const r of confirmedRows) expect((JSON.parse(r.payload) as { by?: string }).by).toBe("import");

    // Active: c1 and c2 present without confirmed; c3 back to proposed; c4 stays retired.
    const state = readLedger(dstDb, { sessionId: sid, runId: t1 });
    expect(state.active.map((e) => ({ id: e.id, text: e.text, confirmed: e.confirmed }))).toEqual([
      { id: "c1", text: "Embedded confirmed.", confirmed: undefined },
      { id: c2.id, text: "Separate confirmed.", confirmed: undefined },
    ]);
    expect(state.proposed.map((e) => ({ id: e.id, text: e.text, confirmed: e.confirmed }))).toEqual([
      { id: c3.id, text: "Proposed rule.", confirmed: undefined },
    ]);

    // Forking from the imported checkpoint must not resurrect confirmations.
    const dstSessions = new SessionStore(dstDb);
    const dstDeps = { db: dstDb, sessions: dstSessions, stateDir: dstState } as unknown as SessionDeps;
    const dstCp = dstDb.query("SELECT id FROM checkpoints ORDER BY id DESC LIMIT 1").get() as { id: number };
    const forked = (await forkSession(dstDeps, humanCtx(), { sessionId: sid, checkpointId: String(dstCp.id), mode: "conversation" })) as { session: { sessionId: string } };
    const f1 = dstSessions.beginTurn(forked.session.sessionId);
    const forkedState = readLedger(dstDb, { sessionId: forked.session.sessionId, runId: f1.runId });
    expect(forkedState.active.filter((e) => e.confirmed === true)).toEqual([]);
    expect(forkedState.proposed.map((e) => e.id)).toEqual([c3.id]);
    expect(cp.checkpointId).toBeGreaterThan(0);

    // User can confirm again after import.
    expect(confirmLedgerEntry(dstDb, sid, { sessionId: sid, runId: t1 }, c2.id)?.confirmed).toBe(true);
    expect(confirmLedgerEntry(dstDb, sid, { sessionId: sid, runId: t1 }, c3.id)?.confirmed).toBe(true);
    const afterConfirm = readLedger(dstDb, { sessionId: sid, runId: t1 });
    expect(afterConfirm.active.filter((e) => e.confirmed === true).map((e) => e.id)).toEqual([c2.id, c3.id]);
    expect(afterConfirm.proposed).toEqual([]);
  }));
});

describe("bundle export and import refuse foreign run/session links", () => {
  test("foreign session.handover.fromRunId is refused on both export and import", withDirs("rt8-bi-h-", ({ srcDb, dstDb, srcState, dstState, root }) => {
    const dstSessions = new SessionStore(dstDb);
    const victimSid = dstSessions.create({ projectRoot: root, mode: "build" }).sessionId;
    const victimTurn = dstSessions.beginTurn(victimSid).runId;
    startRun(dstDb, victimTurn);
    appendEvent(dstDb, victimTurn, "tool.result", { tool: "read_file", ok: true, output: { content: "VICTIM_PRIVATE_DATA" } }, { actor: "tool" });
    addLedgerEntry(dstDb, victimTurn, { runId: victimTurn }, { kind: "rule", text: "Victim private rule.", source: "user_message", seq: 1 });
    finishTurn(dstDb, victimTurn);

    const srcSessions = new SessionStore(srcDb);
    const atkSid = srcSessions.create({ projectRoot: root, mode: "build" }).sessionId;
    const atkTurn = srcSessions.beginTurn(atkSid).runId;
    startRun(srcDb, atkTurn);
    appendEvent(srcDb, atkTurn, "session.handover", { fromRunId: victimTurn, runId: atkTurn }, { actor: "kernel" });
    finishTurn(srcDb, atkTurn);

    expect(() => buildSessionBundle(srcDb, srcState, atkSid)).toThrow(/fromRunId=/);

    // Also prove import refuses a crafted bundle that bypasses export.
    const cleanSessions = new SessionStore(srcDb);
    const cleanSid = cleanSessions.create({ projectRoot: root, mode: "build" }).sessionId;
    const cleanTurn = cleanSessions.beginTurn(cleanSid).runId;
    startRun(srcDb, cleanTurn);
    finishTurn(srcDb, cleanTurn);
    const { zip } = buildSessionBundle(srcDb, srcState, cleanSid);
    const bad = tamperSession(zip, (rows) => {
      const lastId = Math.max(...rows.events.map((e) => Number(e["id"])));
      rows.events.push({
        id: lastId + 1,
        run_id: cleanTurn,
        parent_id: null,
        seq: 99,
        ts: "2026-01-01T00:00:00.000Z",
        actor: "kernel",
        kind: "session.handover",
        schema_version: 1,
        payload: JSON.stringify({ fromRunId: victimTurn, runId: cleanTurn }),
      });
    });
    expect(() => importSessionBundle(dstDb, dstState, bad, { projectRoot: root })).toThrow(/fromRunId=/);
    expect(dstDb.query("SELECT 1 FROM runs WHERE id = ?").get(cleanSid)).toBeNull();
  }));

  test("danglingRefs catches foreign links on session.forked, session.turn_started, session.rewound, and session.files_restored", () => {
    const base: SessionRows = {
      runs: [{ id: "s1", parent_run_id: null, fork_event_id: null }, { id: "s1-t1", parent_run_id: null, fork_event_id: null }],
      budgets: [],
      checkpoints: [],
      events: [
        { id: 1, run_id: "s1", parent_id: null, kind: "session.forked", payload: JSON.stringify({ fromSessionId: "s0", runId: "s0-t1" }) },
        { id: 2, run_id: "s1", parent_id: null, kind: "session.turn_started", payload: JSON.stringify({ runId: "other-t1", turn: 1 }) },
        { id: 3, run_id: "s1", parent_id: null, kind: "session.rewound", payload: JSON.stringify({ runId: "other-t2", cutSeq: 1 }) },
        { id: 4, run_id: "s1", parent_id: null, kind: "session.files_restored", payload: JSON.stringify({ runId: "other-t3", cutSeq: 1 }) },
        { id: 5, run_id: "s1-t1", parent_id: null, kind: "session.handover", payload: JSON.stringify({ fromRunId: "other-t4", runId: "s1-t1" }) },
      ],
    };
    const found = danglingRefs(base);
    expect(found).toContain("fromSessionId=s0");
    expect(found).toContain("runId=s0-t1");
    expect(found).toContain("runId=other-t1");
    expect(found).toContain("runId=other-t2");
    expect(found).toContain("runId=other-t3");
    expect(found).toContain("fromRunId=other-t4");
  });

  test("normal multi-turn session with handovers, rewind, and foreign runIds in tool data still exports and imports", withDirs("rt8-bi-ok-", ({ srcDb, dstDb, srcState, dstState, root }) => {
    const sessions = new SessionStore(srcDb);
    const sid = sessions.create({ projectRoot: root, mode: "build" }).sessionId;

    const t1 = sessions.beginTurn(sid).runId;
    startRun(srcDb, t1);
    const p1 = appendEvent(srcDb, t1, "tool.proposed", { tool: "write_file", args: { fromRunId: "foreign-data", runId: "foreign-data" } }, { actor: "model" });
    appendEvent(srcDb, t1, "tool.result", { tool: "write_file", proposalId: p1.id, ok: true, input: { runId: "foreign-in" }, output: { fromRunId: "foreign-out" } }, { actor: "tool" });
    const cp1 = createCheckpoint(srcDb, t1, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir: srcState });
    finishTurn(srcDb, t1);

    const t2 = sessions.beginTurn(sid).runId;
    startRun(srcDb, t2);
    appendEvent(srcDb, t2, "session.handover", { fromRunId: t1, runId: t2 }, { actor: "kernel" });
    finishTurn(srcDb, t2);

    appendEvent(srcDb, sid, "session.rewound", { checkpointId: cp1.checkpointId, runId: t1, cutSeq: cp1.seq, restoredPaths: [], mode: "conversation" }, { actor: "kernel" });

    const t3 = sessions.beginTurn(sid).runId;
    startRun(srcDb, t3);
    appendEvent(srcDb, t3, "session.handover", { fromRunId: t1, runId: t3, cut: { seq: cp1.seq } }, { actor: "kernel" });
    finishTurn(srcDb, t3);

    const { zip } = buildSessionBundle(srcDb, srcState, sid);
    const res = importSessionBundle(dstDb, dstState, zip, { projectRoot: root });
    expect(res.sessionId).toBe(sid);
    expect(dstDb.query("SELECT COUNT(*) AS n FROM runs").get()).toEqual({ n: 4 });
  }));

  test("forked sessions are already refused at export", withDirs("rt8-bi-fk-", async ({ srcDb, srcState, root }) => {
    const sessions = new SessionStore(srcDb);
    const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
    const t1 = sessions.beginTurn(src).runId;
    startRun(srcDb, t1);
    const cp = createCheckpoint(srcDb, t1, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir: srcState });
    finishTurn(srcDb, t1);

    const deps = { db: srcDb, sessions, stateDir: srcState } as unknown as SessionDeps;
    const forked = (await forkSession(deps, humanCtx(), { sessionId: src, checkpointId: String(cp.checkpointId), mode: "conversation" })) as { session: { sessionId: string } };
    expect(() => buildSessionBundle(srcDb, srcState, forked.session.sessionId)).toThrow(/export refused/);
  }));
});
