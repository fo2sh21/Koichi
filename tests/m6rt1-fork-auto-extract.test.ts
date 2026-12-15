import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addLedgerEntry, readLedger } from "../src/context/ledger/store.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { forkSession } from "../src/daemon/sessions/fork.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";

const TMP = tmpdir();
const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe("fork carries post-fork auto_extract pins of pre-fork messages", () => {
  test("auto_extract decision quoting a pre-fork user message survives the fork", async () => {
    const base = mkdtempSync(join(TMP, "fork-auto-extract-"));
    dirs.push(base);
    const root = join(base, "proj");
    const stateDir = join(base, "state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    const db = openLog(":memory:");
    try {
      const sessions = new SessionStore(db);
      const src = sessions.create({ projectRoot: root, mode: "build", title: "Src" }).sessionId;
      const t1 = sessions.beginTurn(src).runId;
      startRun(db, t1);
      const said = appendTranscript(db, t1, [
        { source: "user", item: { kind: "user_text", text: "Always sign every commit." } },
      ]).event.seq;
      const t2 = sessions.beginTurn(src).runId;
      startRun(db, t2);
      appendEvent(db, t2, "session.handover", { fromRunId: t1 }, { actor: "kernel" });
      const c = createCheckpoint(db, t2, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
      addLedgerEntry(
        db,
        t2,
        { runId: t2 },
        { kind: "decision", text: "Always sign every commit.", source: "auto_extract", seq: said },
      );
      const ctx = {
        connectionId: "c1",
        closed: false,
        client: { clientId: "cli-1", name: "t", kind: "human", scopes: ["read", "operate"], projects: [] },
        channel: "pipe",
        bufferedBytes: () => 0,
        sendNotification: () => {},
        close: () => {},
      } as unknown as ConnectionContext;
      const deps = { db, sessions, stateDir } as never;
      const out = (await forkSession(deps, ctx, {
        sessionId: src,
        checkpointId: String(c.checkpointId),
        mode: "conversation",
      })) as { session: { sessionId: string } };
      const next = sessions.beginTurn(out.session.sessionId);
      expect(readLedger(db, { runId: next.runId }).active.map((e) => e.text)).toEqual([
        "Always sign every commit.",
      ]);
    } finally {
      db.close();
    }
  });
});
