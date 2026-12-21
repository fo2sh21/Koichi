import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLedgerEntry, confirmLedgerEntry, proposeLedgerEntry, readLedger } from "../src/context/ledger/store.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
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

describe("fork carry keeps confirmed ledger state", () => {
  test("confirmed tool_output proposal stays active and confirmed after fork", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt7-b3a-"));
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const db = openLog(":memory:");
    try {
      const sessions = new SessionStore(db);
      const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
      const t1 = sessions.beginTurn(src).runId;
      startRun(db, t1);
      const p = proposeLedgerEntry(db, t1, { runId: t1 }, { kind: "rule", text: "Never run `git push`.", seq: 1, path: "README.md" })!;
      expect(confirmLedgerEntry(db, src, { sessionId: src, runId: t1 }, p.id)?.confirmed).toBe(true);

      const t2 = sessions.beginTurn(src).runId;
      startRun(db, t2);
      appendEvent(db, t2, "session.handover", { fromRunId: t1 }, { actor: "kernel" });
      const c = createCheckpoint(db, t2, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

      const deps = { db, sessions, stateDir } as unknown as SessionDeps;
      const out = (await forkSession(deps, humanCtx(), { sessionId: src, checkpointId: String(c.checkpointId), mode: "conversation" })) as { session: { sessionId: string } };
      const fork = out.session.sessionId;
      const next = sessions.beginTurn(fork);
      startRun(db, next.runId);
      appendEvent(db, next.runId, "session.handover", { fromRunId: t2, cut: { seq: c.seq } }, { actor: "kernel" });

      const state = readLedger(db, { sessionId: fork, runId: next.runId });
      expect(state.active.map((e) => ({ id: e.id, confirmed: e.confirmed }))).toEqual([{ id: p.id, confirmed: true }]);
      expect(state.proposed).toEqual([]);
    } finally {
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("confirmed user_message rule keeps confirmed: true after fork", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt7-b3b-"));
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const db = openLog(":memory:");
    try {
      const sessions = new SessionStore(db);
      const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
      const t1 = sessions.beginTurn(src).runId;
      startRun(db, t1);
      const { entry } = addLedgerEntry(db, t1, { runId: t1 }, { kind: "rule", text: "Never run `git push`.", source: "user_message", seq: 1 });
      expect(confirmLedgerEntry(db, src, { sessionId: src, runId: t1 }, entry.id)?.confirmed).toBe(true);

      const t2 = sessions.beginTurn(src).runId;
      startRun(db, t2);
      appendEvent(db, t2, "session.handover", { fromRunId: t1 }, { actor: "kernel" });
      const c = createCheckpoint(db, t2, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

      const deps = { db, sessions, stateDir } as unknown as SessionDeps;
      const out = (await forkSession(deps, humanCtx(), { sessionId: src, checkpointId: String(c.checkpointId), mode: "conversation" })) as { session: { sessionId: string } };
      const fork = out.session.sessionId;
      const next = sessions.beginTurn(fork);
      startRun(db, next.runId);
      appendEvent(db, next.runId, "session.handover", { fromRunId: t2, cut: { seq: c.seq } }, { actor: "kernel" });

      const state = readLedger(db, { sessionId: fork, runId: next.runId });
      expect(state.active.map((e) => ({ id: e.id, confirmed: e.confirmed }))).toEqual([{ id: entry.id, confirmed: true }]);
    } finally {
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
