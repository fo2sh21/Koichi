import { describe, test, expect } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonAlreadyRunningError, acquireDaemonLock, readDaemonLockRecord } from "../src/daemon/lock.ts";
import { readDaemonEndpoint, resolveDaemonEndpoint } from "../src/daemon/endpoint.ts";
import { PROCESS_START_TOKEN, getHostBootIdentity, initStateDir } from "../src/core/state-dir.ts";

function freshStateDir(): string {
  return mkdtempSync(join(tmpdir(), "daemon-lock-"));
}

function writeRawLock(dir: string, record: Record<string, unknown>): string {
  const paths = initStateDir(dir);
  const lockPath = join(paths.locksDir, "daemon.lock");
  writeFileSync(lockPath, JSON.stringify(record));
  return lockPath;
}

async function spawnSleeper(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], {
    stdio: "ignore",
    windowsHide: true,
  });
  await new Promise<void>((resolve, reject) => {
    child.once("spawn", () => resolve());
    child.once("error", reject);
  });
  return child;
}

describe("daemon lock", () => {
  test("acquire and release round-trips the lock file", () => {
    const dir = freshStateDir();
    try {
      const lock = acquireDaemonLock(dir, "test-endpoint");
      const found = readDaemonLockRecord(dir);
      expect(found?.record.endpoint).toBe("test-endpoint");
      expect(found?.record.pid).toBe(process.pid);
      expect(readDaemonEndpoint(dir)).toBe("test-endpoint");
      lock.release();
      expect(readDaemonLockRecord(dir)).toBeNull();
      expect(readDaemonEndpoint(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("second acquire while live fails naming the pid", () => {
    const dir = freshStateDir();
    try {
      const first = acquireDaemonLock(dir, "endpoint-a");
      try {
        expect(() => acquireDaemonLock(dir, "endpoint-b")).toThrow(`pid ${process.pid}`);
      } finally {
        first.release();
      }
      const second = acquireDaemonLock(dir, "endpoint-b");
      expect(readDaemonEndpoint(dir)).toBe("endpoint-b");
      second.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stale lock from a dead pid is reclaimed", () => {
    const dir = freshStateDir();
    try {
      const paths = initStateDir(dir);
      const lockPath = join(paths.locksDir, "daemon.lock");
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: 2147483647, bootId: "dead", bootEpochMs: 0, processStartToken: "dead", endpoint: "old", createdAtMs: 0 }),
      );
      const lock = acquireDaemonLock(dir, "endpoint-new");
      expect(readDaemonEndpoint(dir)).toBe("endpoint-new");
      lock.release();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("release by a non-owner leaves the file alone", () => {
    const dir = freshStateDir();
    try {
      const paths = initStateDir(dir);
      const lockPath = join(paths.locksDir, "daemon.lock");
      writeFileSync(
        lockPath,
        JSON.stringify({ pid: 2147483647, bootId: "x", bootEpochMs: 0, processStartToken: "x", endpoint: "other", createdAtMs: 0 }),
      );
      const lock = acquireDaemonLock(dir, "endpoint-new");
      writeFileSync(lockPath, JSON.stringify({ pid: 1, endpoint: "foreign" }));
      lock.release();
      expect(readFileSync(lockPath, "utf8")).toContain("foreign");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reclaims a lock whose pid was reused by a newer process", async () => {
    const dir = freshStateDir();
    let child: ChildProcess | null = null;
    try {
      child = await spawnSleeper();
      writeRawLock(dir, {
        pid: child.pid,
        ...getHostBootIdentity(),
        processStartToken: "old-holder",
        endpoint: "old-endpoint",
        createdAtMs: Date.now() - 60000,
      });
      const lock = acquireDaemonLock(dir, "new-endpoint");
      try {
        expect(readDaemonLockRecord(dir)?.record.pid).toBe(process.pid);
        expect(readDaemonEndpoint(dir)).toBe("new-endpoint");
      } finally {
        lock.release();
      }
    } finally {
      child?.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a live real holder is never stolen", () => {
    const dir = freshStateDir();
    try {
      writeRawLock(dir, {
        pid: process.pid,
        ...getHostBootIdentity(),
        processStartToken: PROCESS_START_TOKEN,
        endpoint: "held",
        createdAtMs: Date.now(),
      });
      expect(() => acquireDaemonLock(dir, "new")).toThrow(/daemon already running/);
      expect(readDaemonLockRecord(dir)?.record.endpoint).toBe("held");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("unknown process start time keeps the holder alive", () => {
    const dir = freshStateDir();
    try {
      writeRawLock(dir, {
        pid: process.pid,
        ...getHostBootIdentity(),
        processStartToken: PROCESS_START_TOKEN,
        endpoint: "held",
        createdAtMs: 0,
      });
      expect(() => acquireDaemonLock(dir, "new", { processStartMs: () => null })).toThrow(DaemonAlreadyRunningError);
      expect(readDaemonLockRecord(dir)?.record.endpoint).toBe("held");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("unlink after a stale judgment leaves a freshly written lock alone", () => {
    const dir = freshStateDir();
    try {
      const stale = {
        pid: process.pid,
        ...getHostBootIdentity(),
        processStartToken: PROCESS_START_TOKEN,
        endpoint: "stale",
        createdAtMs: Date.now() - 60000,
      };
      const lockPath = writeRawLock(dir, stale);
      const fresh = {
        pid: process.pid,
        ...getHostBootIdentity(),
        processStartToken: PROCESS_START_TOKEN,
        endpoint: "fresh",
        createdAtMs: Date.now(),
      };
      let lookups = 0;
      const processStartMs = (): number | null => {
        lookups++;
        if (lookups === 1) {
          writeFileSync(lockPath, JSON.stringify(fresh));
          return stale.createdAtMs + 60000;
        }
        return null;
      };
      expect(() => acquireDaemonLock(dir, "new", { processStartMs })).toThrow(DaemonAlreadyRunningError);
      expect(readDaemonLockRecord(dir)?.record.endpoint).toBe("fresh");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("daemon endpoint", () => {
  test("resolves under the state dir and differs per state dir", () => {
    const a = freshStateDir();
    const b = freshStateDir();
    try {
      const ea = resolveDaemonEndpoint(a);
      const eb = resolveDaemonEndpoint(b);
      expect(typeof ea).toBe("string");
      expect(ea.length).toBeGreaterThan(0);
      expect(eb.length).toBeGreaterThan(0);
      expect(ea).not.toBe(eb);
      if (process.platform !== "win32") {
        expect(ea.startsWith(a)).toBe(true);
      } else {
        expect(ea.startsWith("\\\\.\\pipe\\")).toBe(true);
      }
    } finally {
      rmSync(a, { recursive: true, force: true });
      rmSync(b, { recursive: true, force: true });
    }
  });

  test("readDaemonEndpoint is null without a live lock", () => {
    const dir = freshStateDir();
    try {
      expect(readDaemonEndpoint(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
