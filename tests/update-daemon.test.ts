import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, finishRun, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { readIdleState, settleDaemonForUpdate, type IdleState } from "../src/runtime/update/daemon.ts";

const tmpRoots: string[] = [];
afterAll(() => {
  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function dbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "lma-update-idle-"));
  tmpRoots.push(dir);
  return join(dir, "harness.db");
}

function dirOf(path: string): string {
  return path.slice(0, path.lastIndexOf("harness.db"));
}

function makeSession(db: ReturnType<typeof openLog>, sessionId: string): void {
  startRun(db, sessionId);
  appendEvent(db, sessionId, "session.created", { projectRoot: "/", mode: "build" }, { actor: "kernel" });
}

describe("readIdleState", () => {
  test("a missing database is idle", () => {
    const dir = mkdtempSync(join(tmpdir(), "lma-update-idle-"));
    tmpRoots.push(dir);
    expect(readIdleState(dir)).toEqual({ idle: true, activeRuns: [], activeTurns: [], sessionCount: 0 });
  });

  test("an idle session with no turns is idle", () => {
    const path = dbPath();
    const db = openLog(path);
    try {
      makeSession(db, "s-1");
    } finally {
      db.close();
    }
    const state = readIdleState(path.slice(0, path.lastIndexOf("harness.db")));
    expect(state.idle).toBe(true);
    expect(state.sessionCount).toBe(1);
  });

  test("a session turn in flight is busy", () => {
    const path = dbPath();
    const db = openLog(path);
    try {
      makeSession(db, "s-1");
      startRun(db, "turn-1");
      appendEvent(db, "s-1", "session.turn_started", { runId: "turn-1", turn: 1 }, { actor: "kernel" });
    } finally {
      db.close();
    }
    const state = readIdleState(path.slice(0, path.lastIndexOf("harness.db")));
    expect(state.idle).toBe(false);
    expect(state.activeTurns).toEqual(["turn-1"]);
  });

  test("a finished turn is idle again", () => {
    const path = dbPath();
    const db = openLog(path);
    try {
      makeSession(db, "s-1");
      startRun(db, "turn-1");
      appendEvent(db, "s-1", "session.turn_started", { runId: "turn-1", turn: 1 }, { actor: "kernel" });
      appendEvent(db, "s-1", "session.turn_ended", { runId: "turn-1", status: "succeeded" }, { actor: "kernel" });
      setRunStatus(db, "turn-1", "approved", "kernel");
      setRunStatus(db, "turn-1", "running", "kernel");
      finishRun(db, "turn-1", "turn.finished", {}, "succeeded", { actor: "kernel" });
    } finally {
      db.close();
    }
    const state = readIdleState(path.slice(0, path.lastIndexOf("harness.db")));
    expect(state.idle).toBe(true);
    expect(state.activeTurns).toEqual([]);
  });

  test("a running graph run is busy but a finished one is not", () => {
    const path = dbPath();
    const db = openLog(path);
    try {
      startRun(db, "run-live");
      startRun(db, "run-done");
      setRunStatus(db, "run-done", "approved", "kernel");
      setRunStatus(db, "run-done", "running", "kernel");
      finishRun(db, "run-done", "run.finished", {}, "succeeded", { actor: "kernel" });
    } finally {
      db.close();
    }
    const state = readIdleState(path.slice(0, path.lastIndexOf("harness.db")));
    expect(state.idle).toBe(false);
    expect(state.activeRuns).toEqual(["run-live"]);
  });
});

describe("settleDaemonForUpdate", () => {
  const IDLE: IdleState = { idle: true, activeRuns: [], activeTurns: [], sessionCount: 0 };

  test("no daemon means absent", async () => {
    const res = await settleDaemonForUpdate("/nonexistent-state-dir", {
      readEndpoint: () => null,
      readIdle: async () => IDLE,
      connect: async () => {
        throw new Error("must not connect");
      },
    });
    expect(res.action).toBe("absent");
  });

  test("unreachable daemon means absent", async () => {
    const res = await settleDaemonForUpdate("/stale-lock", {
      readEndpoint: () => "stale-endpoint",
      readIdle: async () => IDLE,
      connect: async () => {
        throw new Error("no daemon running");
      },
    });
    expect(res.action).toBe("absent");
  });

  test("idle daemon means shutdown requested and the connection is released", async () => {
    let closed = 0;
    const res = await settleDaemonForUpdate("/state", {
      readEndpoint: () => "endpoint",
      readIdle: async () => IDLE,
      connect: async () => ({
        close: async () => {
          closed++;
        },
      }),
    });
    expect(res.action).toBe("shutdown-requested");
    expect(closed).toBe(1);
    expect(res.message).toContain("idle");
  });

  test("busy daemon is left running", async () => {
    let closed = 0;
    const res = await settleDaemonForUpdate("/state", {
      readEndpoint: () => "endpoint",
      readIdle: async () => ({ idle: false, activeRuns: ["run-1"], activeTurns: [], sessionCount: 1 }),
      connect: async () => ({
        close: async () => {
          closed++;
        },
      }),
    });
    expect(res.action).toBe("busy-left");
    expect(closed).toBe(1);
    expect(res.message).toContain("left running");
  });
});
