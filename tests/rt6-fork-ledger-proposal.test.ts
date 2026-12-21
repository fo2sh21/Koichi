import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proposeLedgerEntry, readLedger } from "../src/context/ledger/store.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { forkSession } from "../src/daemon/sessions/fork.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

describe("fork carry keeps open ledger proposals", () => {
  test("an unconfirmed tool_output proposal is not marked retired by user on fork", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt6-fork-ledger-"));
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
      const p = proposeLedgerEntry(db, t1, { runId: t1 }, { kind: "rule", text: "Never run the e2e suite locally.", seq: 1, path: "README.md" })!;
      const t2 = sessions.beginTurn(src).runId;
      startRun(db, t2);
      appendEvent(db, t2, "session.handover", { fromRunId: t1 }, { actor: "kernel" });
      const c = createCheckpoint(db, t2, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
      const ctx = {
        connectionId: "c1",
        closed: false,
        client: { clientId: "cli-1", name: "t", kind: "human", scopes: ["read", "operate"], projects: [] },
        channel: "pipe",
        bufferedBytes: () => 0,
        sendNotification: () => {},
        close: () => {},
      } as unknown as ConnectionContext;
      const deps = { db, sessions, stateDir } as unknown as SessionDeps;
      const out = (await forkSession(deps, ctx, { sessionId: src, checkpointId: String(c.checkpointId), mode: "conversation" })) as { session: { sessionId: string } };
      const fork = out.session.sessionId;
      const next = sessions.beginTurn(fork);

      const retired = db
        .query("SELECT kind, payload FROM events WHERE run_id = ? AND kind = 'constraint.retired'")
        .all(fork) as { kind: string; payload: string }[];
      expect(retired).toEqual([]);
      expect(readLedger(db, { sessionId: fork, runId: next.runId }).proposed.map((e) => e.id)).toEqual([p.id]);
    } finally {
      db.close();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
