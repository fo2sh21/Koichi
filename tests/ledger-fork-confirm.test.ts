import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLedgerEntry, readLedger } from "../src/context/ledger/store.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { forkSession } from "../src/daemon/sessions/fork.ts";
import { ledgerConfirm } from "../src/daemon/sessions/ledger-methods.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const ctx = {
  connectionId: "c1",
  closed: false,
  client: { clientId: "cli-1", name: "t", kind: "human", scopes: ["read", "operate"], projects: [] },
  channel: "pipe",
  bufferedBytes: () => 0,
  sendNotification: () => {},
  close: () => {},
} as unknown as ConnectionContext;

test("a fork keeps the user's confirmation of a carried entry", async () => {
  const base = mkdtempSync(join(tmpdir(), "ledger-fork-confirm-"));
  dirs.push(base);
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
    const said = appendTranscript(db, t1, [{ source: "user", item: { kind: "user_text", text: "Never push to main. Keep logs." } }]).event.seq;
    addLedgerEntry(db, t1, { runId: t1 }, { kind: "rule", text: "Never push to main.", source: "user_message", seq: said });
    addLedgerEntry(db, t1, { runId: t1 }, { kind: "rule", text: "Keep logs.", source: "user_message", seq: said });
    const deps = { db, sessions, stateDir } as unknown as SessionDeps;
    ledgerConfirm(deps, { sessionId: src, id: "c1" });
    const t2 = sessions.beginTurn(src).runId;
    startRun(db, t2);
    appendEvent(db, t2, "session.handover", { fromRunId: t1 }, { actor: "kernel" });
    const c = createCheckpoint(db, t2, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
    const out = (await forkSession(deps, ctx, { sessionId: src, checkpointId: String(c.checkpointId), mode: "conversation" })) as { session: { sessionId: string } };
    const next = sessions.beginTurn(out.session.sessionId);
    const active = readLedger(db, { runId: next.runId }).active;
    expect(active.map((e) => [e.id, e.confirmed === true])).toEqual([["c1", true], ["c2", false]]);
  } finally {
    db.close();
  }
});
