import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import type { ConnectionContext } from "../src/daemon/connection.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { handleFilesWrite } from "../src/daemon/files-write.ts";
import { forkSession } from "../src/daemon/sessions/fork.ts";
import { runRewind } from "../src/daemon/sessions/rewind-command.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { interruptTurn, startTurn, type SessionDeps } from "../src/daemon/sessions/turns.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function humanCtx(): ConnectionContext {
  return {
    connectionId: "conn",
    closed: false,
    client: { clientId: "c", name: "c", kind: "human", scopes: ["read", "operate", "approve"], projects: [] },
    channel: "pipe",
    bufferedBytes: () => 0,
    sendNotification: () => {},
    close: () => {},
  } as unknown as ConnectionContext;
}

async function withSetup(
  providerFactory: SessionDeps["providerFactory"],
  run: (args: { base: string; root: string; stateDir: string; db: ReturnType<typeof openLog>; sessions: SessionStore; deps: SessionDeps }) => Promise<void> | void,
): Promise<void> {
  const base = mkdtempSync(join(tmpdir(), "rt9-424-"));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const prev = process.env.KOICHI_USER_CONFIG;
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const deps: SessionDeps = {
    db,
    sessions,
    fanout: new Fanout({ db, sessions }),
    stateDir,
    catalog: defaultCatalog(),
    ...(providerFactory ? { providerFactory } : {}),
  };
  try {
    await run({ base, root, stateDir, db, sessions, deps });
  } finally {
    db.close();
    if (prev === undefined) delete process.env.KOICHI_USER_CONFIG;
    else process.env.KOICHI_USER_CONFIG = prev;
  }
}

function expectInvalidState(fn: () => unknown): void {
  let error: unknown = null;
  try {
    fn();
  } catch (e) {
    error = e;
  }
  expect((error as { code?: number } | null)?.code).toBe(-32005);
}

async function expectInvalidStateAsync(fn: () => Promise<unknown>): Promise<void> {
  let error: unknown = null;
  try {
    await fn();
  } catch (e) {
    error = e;
  }
  expect((error as { code?: number } | null)?.code).toBe(-32005);
}

describe("rt9 interrupt and busy session guards", () => {
  test("interrupting a waiting turn leaves queued steers for the next prompt", async () => {
    await withSetup(undefined, async ({ root, sessions, deps }) => {
      let calls = 0;
      deps.providerFactory = () =>
        createStubProvider(() => {
          calls++;
          return calls === 1
            ? stubTurn({ calls: [{ id: "q1", name: "ask_user", args: { question: "Continue?" } }] })
            : stubTurn({ text: "ran steer" });
        });
      const rec = sessions.create({ projectRoot: root, mode: "build" });
      startTurn(deps, rec.sessionId, "First task");
      await sessions.get(rec.sessionId)!.turn?.settled;
      expect(calls).toBe(1);
      rec.steerQueue.push({ text: "Keep this steer", origin: "human" });

      interruptTurn(deps, rec.sessionId);
      await Promise.resolve();
      await Promise.resolve();

      expect(calls).toBe(1);
      expect(sessions.get(rec.sessionId)!.turn).toBeNull();
      expect(rec.steerQueue).toHaveLength(1);

      const next = startTurn(deps, rec.sessionId, "Next prompt");
      expect(next).not.toBeNull();
      expect(rec.turn!.execBase.promptParts!.map((p) => p.text)).toEqual(["Keep this steer", "Next prompt"]);
      expect(rec.steerQueue).toHaveLength(0);
      await rec.turn!.settled;
      expect(calls).toBe(2);
    });
  });

  test("file restore marks the session busy and refuses turn, write, fork and rewind until done", async () => {
    const provider = createStubProvider(() => stubTurn({ text: "ok" }));
    await withSetup(() => provider, async ({ root, stateDir, db, sessions, deps }) => {
      const sid = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
      const t1 = sessions.beginTurn(sid);
      startRun(db, t1.runId);
      const cp = createCheckpoint(db, t1.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
      db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(t1.runId);

      const forkP = forkSession(deps, humanCtx(), {
        sessionId: sid,
        checkpointId: String(cp.checkpointId),
        mode: "both",
      });
      expect(sessions.get(sid)!.busy).toBe(true);

      expectInvalidState(() => startTurn(deps, sid, "During restore"));
      const writeP = handleFilesWrite(
        { sessionId: sid, path: join(root, "x.txt"), content: "x" },
        humanCtx(),
        deps,
        {} as never,
      );
      const fork2P = forkSession(deps, humanCtx(), {
        sessionId: sid,
        checkpointId: String(cp.checkpointId),
        mode: "conversation",
      });
      const rewindP = runRewind(deps, sid, String(cp.checkpointId), { mode: "files" });
      await expectInvalidStateAsync(() => writeP);
      await expectInvalidStateAsync(() => fork2P);
      await expectInvalidStateAsync(() => rewindP);

      await forkP;
      expect(sessions.get(sid)!.busy).toBe(false);
      const next = startTurn(deps, sid, "After restore");
      expect(next).not.toBeNull();
      await sessions.get(sid)!.turn?.settled;
    });
  });

  test("a failed file restore clears the busy flag", async () => {
    await withSetup(undefined, async ({ root, db, sessions, deps }) => {
      const sid = sessions.create({ projectRoot: root, mode: "build" }).sessionId;
      const t1 = sessions.beginTurn(sid);
      startRun(db, t1.runId);
      db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(t1.runId);
      const t2 = sessions.beginTurn(sid);
      startRun(db, t2.runId);
      db.query("UPDATE runs SET status = 'succeeded' WHERE id = ?").run(t2.runId);
      const cp = createCheckpoint(db, t1.runId, { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir: deps.stateDir });
      appendEvent(db, t2.runId, "unconfirmed_effect", { effectId: 1 }, { actor: "kernel" });
      expect(sessions.get(sid)!.busy).toBe(false);
      await expectInvalidStateAsync(() => runRewind(deps, sid, String(cp.checkpointId), { mode: "files" }));
      expect(sessions.get(sid)!.busy).toBe(false);
    });
  });
});
