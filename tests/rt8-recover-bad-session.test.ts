import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, startRun } from "../src/core/event-log.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { recoverSessions } from "../src/daemon/sessions/recovery.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { interruptTurn, turnExecBase, startTurn, type SessionDeps } from "../src/daemon/sessions/turns.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { createStubProvider, stubTurn } from "../src/providers/stub.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const dirs: string[] = [];
const prevConfig = process.env.KOICHI_USER_CONFIG;
afterAll(() => {
  if (prevConfig === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = prevConfig;
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function mk(prefix: string) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const configPath = join(base, "user-config.json");
  process.env.KOICHI_USER_CONFIG = configPath;
  return { base, root, stateDir, configPath };
}

function depsFor(db: ReturnType<typeof openLog>, stateDir: string): SessionDeps {
  const sessions = new SessionStore(db);
  return { db, sessions, fanout: new Fanout({ db, sessions }), stateDir, catalog: defaultCatalog() };
}

function addPaused(deps: SessionDeps, root: string, model?: string): { sessionId: string; runId: string } {
  const sessionId = deps.sessions.create({ projectRoot: root, mode: "build", ...(model ? { model } : {}) }).sessionId;
  const runId = deps.sessions.beginTurn(sessionId).runId;
  startRun(deps.db, runId);
  deps.db.query("UPDATE runs SET status = 'paused' WHERE id = ?").run(runId);
  const prop = deps.db
    .query("INSERT INTO events (run_id, seq, ts, actor, kind, payload) VALUES (?, 1, ?, 'model', 'tool.proposed', ?)")
    .run(runId, new Date().toISOString(), JSON.stringify({ tool: "run_cmd", args: { command: "echo hi" } }));
  deps.db
    .query("INSERT INTO events (run_id, seq, ts, actor, kind, parent_id, payload) VALUES (?, 2, ?, 'kernel', 'run.paused', ?, ?)")
    .run(
      runId,
      new Date().toISOString(),
      prop.lastInsertRowid,
      JSON.stringify({ reason: "awaiting-ask", tool: "run_cmd" }),
    );
  return { sessionId, runId };
}

function addOrphanedRunning(deps: SessionDeps, root: string): { sessionId: string; runId: string } {
  const sessionId = deps.sessions.create({ projectRoot: root, mode: "build" }).sessionId;
  const runId = deps.sessions.beginTurn(sessionId).runId;
  startRun(deps.db, runId);
  deps.db.query("UPDATE runs SET status = 'running' WHERE id = ?").run(runId);
  return { sessionId, runId };
}

function runStatus(db: ReturnType<typeof openLog>, runId: string): string {
  return (db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string }).status;
}

describe("rt8 recovery isolates bad paused sessions", () => {
  test("removed model: bad paused session waits with its ask, healthy ask kept, older running interrupted, warning printed", async () => {
    const { root, stateDir } = mk("rt8-rec-model-");
    const db = openLog(":memory:");
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      const deps = depsFor(db, stateDir);
      const bad = addPaused(deps, root, "bad/model");
      const healthy = addPaused(deps, root);
      const old = addOrphanedRunning(deps, root);

      expect(() => recoverSessions(deps)).not.toThrow();

      expect(runStatus(db, bad.runId)).toBe("paused");
      const badTurn = deps.sessions.get(bad.sessionId)?.turn;
      expect(badTurn?.phase).toBe("waiting");
      expect(badTurn?.pendingAsk?.askId).toMatch(/^p\d+$/);
      expect(runStatus(db, old.runId)).toBe("interrupted");
      const kept = deps.sessions.get(healthy.sessionId)?.turn;
      expect(kept?.phase).toBe("waiting");
      expect(kept?.pendingAsk?.askId).toMatch(/^p\d+$/);
      expect(runStatus(db, healthy.runId)).toBe("paused");

      const warning = errors.find((line) => line.includes(bad.sessionId));
      expect(warning).toBeDefined();
      expect(warning).toMatch(/bad/);

      deps.sessions.setModel(bad.sessionId, "");
      const fixed = deps.sessions.get(bad.sessionId)!;
      expect(() => turnExecBase(deps, fixed)).not.toThrow();
      interruptTurn(deps, bad.sessionId);
      expect(deps.sessions.get(bad.sessionId)?.turn).toBeNull();
      const withStub: SessionDeps = { ...deps, providerFactory: () => createStubProvider(() => stubTurn({ text: "ok" })) };
      const runId = startTurn(withStub, bad.sessionId, "hello again");
      expect(runId).not.toBeNull();
      await withStub.sessions.get(bad.sessionId)?.turn?.settled;
      expect(runStatus(db, runId!)).toBe("succeeded");
    } finally {
      console.error = origError;
      db.close();
    }
  });

  test("invalid context.softWindow: recovery does not throw and the session waits with its ask", () => {
    const { stateDir, configPath } = mk("rt8-rec-window-");
    const cfg = JSON.stringify({ context: { softWindow: 500 } });
    writeFileSync(configPath, cfg);
    writeFileSync(join(stateDir, "config.jsonc"), cfg);
    const db = openLog(":memory:");
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      const deps = depsFor(db, stateDir);
      const bad = addPaused(deps, join(stateDir, "unused"));
      expect(() => recoverSessions(deps)).not.toThrow();
      expect(runStatus(db, bad.runId)).toBe("paused");
      const badTurn = deps.sessions.get(bad.sessionId)?.turn;
      expect(badTurn?.phase).toBe("waiting");
      expect(badTurn?.pendingAsk?.askId).toMatch(/^p\d+$/);
      const warning = errors.find((line) => line.includes(bad.sessionId));
      expect(warning).toBeDefined();
      expect(warning).toMatch(/softWindow/);
    } finally {
      console.error = origError;
      db.close();
    }
  });

  test("startDaemon starts with a bad paused session and a control session", async () => {
    for (const badConfig of [false, true]) {
      const { root, stateDir, configPath } = mk("rt8-rec-daemon-");
      if (badConfig) {
        const cfg = JSON.stringify({ context: { softWindow: 500 } });
        writeFileSync(configPath, cfg);
        writeFileSync(join(stateDir, "config.jsonc"), cfg);
      }
      const db = openLog(join(stateDir, "harness.db"));
      const deps = depsFor(db, stateDir);
      const paused = addPaused(deps, root, badConfig ? undefined : "bad/model");
      try {
        const daemon = await startDaemon({ stateDir, db, catalog: defaultCatalog(), stdio: true } as never);
        await daemon.close();
        expect(runStatus(db, paused.runId)).toBe("paused");
      } finally {
        try {
          db.close();
        } catch {}
      }
    }
  }, 15000);
});
