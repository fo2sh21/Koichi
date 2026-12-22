import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog, readRun, startRun } from "../src/core/event-log.ts";
import { Fanout } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";
import { settleTurn, stopAllTurns, type SessionDeps } from "../src/daemon/sessions/turns.ts";
import type { GraphRunOutcome } from "../src/graph/executor.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";

const dirs: string[] = [];
const prevCfg = process.env.KOICHI_USER_CONFIG;
afterAll(() => {
  if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
  else process.env.KOICHI_USER_CONFIG = prevCfg;
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function setup(base: string) {
  process.env.KOICHI_USER_CONFIG = join(base, "user-config.json");
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root);
  mkdirSync(stateDir);
  const db = openLog(":memory:");
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions });
  const deps: SessionDeps = { db, sessions, fanout, stateDir, catalog: defaultCatalog() };
  const rec = sessions.create({ projectRoot: root, mode: "build" });
  return { db, sessions, deps, rec };
}

function attachTurn(db: ReturnType<typeof openLog>, sessions: SessionStore, rec: ReturnType<SessionStore["create"]>) {
  const begun = sessions.beginTurn(rec.sessionId);
  startRun(db, begun.runId);
  rec.turn = {
    runId: begun.runId,
    controller: new AbortController(),
    phase: "running",
    pendingAsk: null,
    execBase: {} as never,
    settled: Promise.resolve(),
  };
  return begun;
}

const outcome = (runId: string, status: GraphRunOutcome["status"]): GraphRunOutcome => ({
  runId,
  status,
  terminal: true,
  state: {},
  events: [],
});

describe("rt10 interrupted turns leave queued steers for the next prompt", () => {
  test("settling an interrupted turn does not auto-start a follow-up and keeps the steer queued", () => {
    const base = mkdtempSync(join(tmpdir(), "rt10-interrupted-"));
    dirs.push(base);
    const { db, sessions, deps, rec } = setup(base);
    try {
      const turn = attachTurn(db, sessions, rec);
      rec.steerQueue.push({ text: "Queued steer", origin: "human" });
      settleTurn(deps, rec, turn.runId, outcome(turn.runId, "interrupted"));
      expect(rec.turn).toBeNull();
      expect(rec.steerQueue.map((p) => p.text)).toEqual(["Queued steer"]);
      const starts = readRun(db, rec.sessionId).filter((e) => e.kind === "session.turn_started");
      expect(starts).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("stopAllTurns keeps a waiting session's queued steer but clears a running turn's queue", async () => {
    const base = mkdtempSync(join(tmpdir(), "rt10-interrupted-"));
    dirs.push(base);
    const { db, sessions, rec } = setup(base);
    try {
      const waitingTurn = attachTurn(db, sessions, rec);
      rec.turn!.phase = "waiting";
      rec.steerQueue.push({ text: "Keep for waiting", origin: "human" });

      const other = sessions.create({ projectRoot: join(base, "proj"), mode: "build" });
      const running = attachTurn(db, sessions, other);
      let aborted = false;
      other.turn!.controller.signal.addEventListener("abort", () => {
        aborted = true;
      });
      other.turn!.settled = new Promise<void>((resolve) => {
        other.turn!.controller.signal.addEventListener("abort", () => resolve());
      });
      other.steerQueue.push({ text: "Drop for stopped", origin: "human" });

      await stopAllTurns(sessions, 100);
      expect(aborted).toBe(true);
      expect(rec.turn?.runId).toBe(waitingTurn.runId);
      expect(rec.turn?.phase).toBe("waiting");
      expect(rec.steerQueue.map((p) => p.text)).toEqual(["Keep for waiting"]);
      expect(other.steerQueue).toEqual([]);
      expect(other.turn?.runId).toBe(running.runId);
      expect(other.turn!.controller.signal.aborted).toBe(true);
    } finally {
      db.close();
    }
  });
});
