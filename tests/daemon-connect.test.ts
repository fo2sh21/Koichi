import { describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { openLog } from "../src/core/event-log.ts";
import { PROCESS_START_TOKEN, getHostBootIdentity, initStateDir } from "../src/core/state-dir.ts";
import { daemonLogPath } from "../src/daemon/daemon-log.ts";
import { resolveDaemonEndpoint } from "../src/daemon/endpoint.ts";
import { startDaemon, type Daemon } from "../src/daemon/server.ts";
import { DaemonConnectError, connectDaemon } from "../src/runtime/daemon-connect.ts";

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
    return null;
  } catch (e) {
    return e;
  }
}

function fakeChild(): ChildProcess & EventEmitter {
  const child = new EventEmitter();
  Object.assign(child, { unref: () => child, kill: () => true });
  return child as unknown as ChildProcess & EventEmitter;
}

function spawnOf(child: ChildProcess): typeof spawn {
  return (() => child) as unknown as typeof spawn;
}

function freshStateDir(): string {
  return mkdtempSync(join(tmpdir(), "daemon-connect-"));
}

function writeLiveRecord(dir: string, endpoint: string, createdAtMs: number): void {
  const paths = initStateDir(dir);
  writeFileSync(
    join(paths.locksDir, "daemon.lock"),
    JSON.stringify({
      pid: process.pid,
      ...getHostBootIdentity(),
      processStartToken: PROCESS_START_TOKEN,
      endpoint,
      createdAtMs,
    }),
  );
}

describe("daemon connect", () => {
  test("keeps waiting past ten seconds for a slow daemon start", async () => {
    const dir = freshStateDir();
    const child = fakeChild();
    const started: { daemon: Daemon | null; db: ReturnType<typeof openLog> | null } = {
      daemon: null,
      db: null,
    };
    const start = Date.now();
    let nowMs = start;
    const notes: string[] = [];
    try {
      const client = await connectDaemon(dir, false, undefined, () => {}, undefined, (m) => notes.push(m), {
        now: () => nowMs,
        spawn: spawnOf(child),
        delay: async () => {
          nowMs += 5000;
          if (started.daemon === null && nowMs - start >= 49000) {
            started.db = openLog(":memory:");
            started.daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: dir, db: started.db });
          }
        },
      });
      try {
        expect(nowMs - start).toBeGreaterThanOrEqual(49000);
        expect(notes.length).toBe(1);
        expect(notes[0]).toContain("starting its background process");
        expect(typeof client.close).toBe("function");
      } finally {
        await client.close();
      }
    } finally {
      if (started.daemon) await started.daemon.close();
      started.db?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("child exits with no live holder fails at once with the log path", async () => {
    const dir = freshStateDir();
    const child = fakeChild();
    let delays = 0;
    try {
      const err = await rejection(
        connectDaemon(dir, false, undefined, () => {}, undefined, undefined, {
          spawn: spawnOf(child),
          delay: async () => {
            delays++;
            child.emit("exit", 1, null);
          },
        }),
      );
      expect(err).toBeInstanceOf(DaemonConnectError);
      expect((err as Error).message).toContain("stopped while starting");
      expect((err as Error).message).toContain(daemonLogPath(dir));
      expect((err as Error).message).not.toContain("exec:");
      expect(delays).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("spawn error fails at once with the log path", async () => {
    const dir = freshStateDir();
    const child = fakeChild();
    try {
      const err = await rejection(
        connectDaemon(dir, false, undefined, () => {}, undefined, undefined, {
          spawn: spawnOf(child),
          delay: async () => {
            child.emit("error", new Error("spawn ENOENT"));
          },
        }),
      );
      expect(err).toBeInstanceOf(DaemonConnectError);
      expect((err as Error).message).toContain("spawn ENOENT");
      expect((err as Error).message).toContain(daemonLogPath(dir));
      expect((err as Error).message).not.toContain("exec:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("child exits but another daemon answers", async () => {
    const dir = freshStateDir();
    const child = fakeChild();
    const started: { daemon: Daemon | null; db: ReturnType<typeof openLog> | null } = {
      daemon: null,
      db: null,
    };
    try {
      const client = await connectDaemon(dir, false, undefined, () => {}, undefined, undefined, {
        spawn: spawnOf(child),
        delay: async () => {
          if (started.daemon === null) {
            started.db = openLog(":memory:");
            started.daemon = await startDaemon({ catalog: defaultCatalog(), stateDir: dir, db: started.db });
            child.emit("exit", 1, null);
          }
        },
      });
      try {
        expect(typeof client.close).toBe("function");
      } finally {
        await client.close();
      }
    } finally {
      if (started.daemon) await started.daemon.close();
      started.db?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a live holder that does not answer fails fifteen seconds after its lock appeared", async () => {
    const dir = freshStateDir();
    const child = fakeChild();
    const base = Date.now();
    let nowMs = base;
    writeLiveRecord(dir, resolveDaemonEndpoint(dir), base);
    try {
      const err = await rejection(
        connectDaemon(dir, false, undefined, () => {}, undefined, undefined, {
          now: () => nowMs,
          spawn: spawnOf(child),
          delay: async () => {
            nowMs += 1000;
            child.emit("exit", 1, null);
          },
        }),
      );
      expect(err).toBeInstanceOf(DaemonConnectError);
      expect((err as Error).message).toContain("running but not answering");
      expect((err as Error).message).toContain(daemonLogPath(dir));
      expect((err as Error).message).not.toContain("exec:");
      expect(nowMs - base).toBeGreaterThanOrEqual(15000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the waiting note is printed once after three seconds and then times out", async () => {
    const dir = freshStateDir();
    const child = fakeChild();
    const notes: string[] = [];
    let nowMs = 1_000_000;
    try {
      const err = await rejection(
        connectDaemon(dir, false, undefined, () => {}, undefined, (m) => notes.push(m), {
          now: () => nowMs,
          spawn: spawnOf(child),
          delay: async () => {
            nowMs += 1000;
          },
        }),
      );
      expect(notes.length).toBe(1);
      expect(notes[0]).toContain("starting its background process");
      expect(err).toBeInstanceOf(DaemonConnectError);
      expect((err as Error).message).toContain("did not start in time");
      expect((err as Error).message).toContain(daemonLogPath(dir));
      expect((err as Error).message).not.toContain("exec:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
