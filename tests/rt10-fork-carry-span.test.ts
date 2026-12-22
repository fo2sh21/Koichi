import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLedgerEntry, readLedger } from "../src/context/ledger/store.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { forkSession } from "../src/daemon/sessions/fork.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import type { SessionDeps } from "../src/daemon/sessions/turns.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
const prevCfg = process.env.KOICHI_USER_CONFIG;
afterAll(() => {
  if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = prevCfg;
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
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

describe("rt10 fork carry respects branch span bounds", () => {
  test("fork filters carried constraint.added rows by the run's active branch span", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt10-fork-span-"));
    dirs.push(base);
    process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root);
    mkdirSync(stateDir);
    const db = openLog(":memory:");
    try {
      const sessions = new SessionStore(db);
      const fanout = new Fanout({ db, sessions });
      const deps: SessionDeps = { db, sessions, fanout, stateDir, catalog: defaultCatalog() };
      const src = sessions.create({ projectRoot: root, mode: "build" }).sessionId;

      const b1 = sessions.beginTurn(src);
      startRun(db, b1.runId);
      const userEv = appendTranscript(db, b1.runId, [
        { source: "user", item: { kind: "user_text", text: "Prefer bun over node for scripts." } },
      ]);
      addLedgerEntry(
        db,
        b1.runId,
        { sessionId: src, runId: b1.runId },
        { kind: "decision", text: "Keep the decision made before the fork.", source: "note_decision", seq: userEv.event.seq },
      );
      const cp1 = createCheckpoint(db, b1.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });

      const b2 = sessions.beginTurn(src);
      startRun(db, b2.runId);
      appendEvent(db, b2.runId, "session.handover", { fromRunId: b1.runId }, { actor: "kernel" });
      const cp2Mid = createCheckpoint(db, b2.runId, { registry: defaultRegistry(), label: "MID_TURN", projectRoot: root, stateDir });
      addLedgerEntry(
        db,
        b2.runId,
        { sessionId: src, runId: b2.runId },
        { kind: "decision", text: "Prefer bun over node for scripts.", source: "note_decision", seq: userEv.event.seq },
      );
      appendEvent(
        db,
        src,
        "session.rewound",
        { checkpointId: cp2Mid.checkpointId, runId: b2.runId, cutSeq: cp2Mid.seq, restoredPaths: [], mode: "conversation" },
        { actor: "kernel" },
      );

      const forked = (await forkSession(deps, humanCtx(), {
        sessionId: src,
        checkpointId: String(cp1.checkpointId),
        mode: "conversation",
      })) as { session: { sessionId: string } };
      expect(readLedger(db, { sessionId: forked.session.sessionId }).active.map((e) => e.text)).toEqual([
        "Keep the decision made before the fork.",
      ]);
    } finally {
      db.close();
    }
  });
});
