import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getHostBootIdentity, PROCESS_START_TOKEN } from "../src/core/state-dir.ts";
import { acquireStoreShared, tryAcquireStoreExclusive } from "../src/core/store/store-lease.ts";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function cleanup(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function leaseNames(dir: string): string[] {
  return readdirSync(join(dir, "objects", "lease")).sort();
}

function deadRecord() {
  const { bootId, bootEpochMs } = getHostBootIdentity();
  return {
    pid: 2147483647,
    bootId,
    bootEpochMs,
    processStartToken: "dead-token",
    createdAtMs: Date.now(),
  };
}

describe("store lease", () => {
  test("shared + shared coexist and release is idempotent", () => {
    const dir = tempDir("lma-lease-shared-");
    try {
      const s1 = acquireStoreShared(dir);
      const s2 = acquireStoreShared(dir);
      expect(leaseNames(dir).filter((f) => f.startsWith("shared-"))).toHaveLength(2);
      s1.release();
      s1.release();
      expect(leaseNames(dir).filter((f) => f.startsWith("shared-"))).toHaveLength(1);
      s2.release();
      expect(leaseNames(dir)).toHaveLength(0);
    } finally {
      cleanup(dir);
    }
  });

  test("exclusive returns null while a live shared exists and succeeds once released", () => {
    const dir = tempDir("lma-lease-excl-");
    try {
      const shared = acquireStoreShared(dir);
      expect(tryAcquireStoreExclusive(dir, { waitMs: 100 })).toBeNull();
      expect(leaseNames(dir).some((f) => f === "exclusive.json")).toBe(false);
      shared.release();
      const excl = tryAcquireStoreExclusive(dir, { waitMs: 100 });
      expect(excl).not.toBeNull();
      excl!.release();
      excl!.release();
      expect(leaseNames(dir)).toHaveLength(0);
    } finally {
      cleanup(dir);
    }
  });

  test("a stale exclusive is taken over", () => {
    const dir = tempDir("lma-lease-staleex-");
    try {
      const excl = tryAcquireStoreExclusive(dir);
      expect(excl).not.toBeNull();
      excl!.release();
      writeFileSync(
        join(dir, "objects", "lease", "exclusive.json"),
        JSON.stringify(deadRecord()),
        { mode: 0o600 },
      );
      const taken = tryAcquireStoreExclusive(dir);
      expect(taken).not.toBeNull();
      taken!.release();
      expect(leaseNames(dir)).toHaveLength(0);
    } finally {
      cleanup(dir);
    }
  });

  test("a stale exclusive with a wrong boot id is taken over", () => {
    const dir = tempDir("lma-lease-staleboot-");
    try {
      mkdirSync(join(dir, "objects", "lease"), { recursive: true });
      writeFileSync(
        join(dir, "objects", "lease", "exclusive.json"),
        JSON.stringify({
          pid: process.pid,
          bootId: "dead-boot-id",
          bootEpochMs: 0,
          processStartToken: PROCESS_START_TOKEN,
          createdAtMs: Date.now(),
        }),
        { mode: 0o600 },
      );
      const taken = tryAcquireStoreExclusive(dir);
      expect(taken).not.toBeNull();
      taken!.release();
    } finally {
      cleanup(dir);
    }
  });

  test("a stale shared file does not block exclusive and is deleted", () => {
    const dir = tempDir("lma-lease-stalesh-");
    try {
      const holder = acquireStoreShared(dir);
      holder.release();
      const names = leaseNames(dir);
      expect(names).toHaveLength(0);
      mkdirSync(join(dir, "objects", "lease"), { recursive: true });
      writeFileSync(join(dir, "objects", "lease", "shared-deadbeef.json"), JSON.stringify(deadRecord()), {
        mode: 0o600,
      });
      const excl = tryAcquireStoreExclusive(dir);
      expect(excl).not.toBeNull();
      expect(leaseNames(dir)).toEqual(["exclusive.json"]);
      excl!.release();
    } finally {
      cleanup(dir);
    }
  });

  test("shared throws on timeout while a live exclusive is held", () => {
    const dir = tempDir("lma-lease-timeout-");
    try {
      const excl = tryAcquireStoreExclusive(dir);
      expect(excl).not.toBeNull();
      expect(() => acquireStoreShared(dir, { timeoutMs: 150 })).toThrow(/timed out/);
      expect(leaseNames(dir).filter((f) => f.startsWith("shared-"))).toHaveLength(0);
      excl!.release();
      const shared = acquireStoreShared(dir, { timeoutMs: 1000 });
      shared.release();
    } finally {
      cleanup(dir);
    }
  });

  test("shared waits while a live exclusive exists and proceeds after it is gone", async () => {
    const dir = tempDir("lma-lease-wait-");
    let child: ReturnType<typeof Bun.spawn> | null = null;
    try {
      const script = join(dir, "sleeper.js");
      writeFileSync(script, "await new Promise((r) => setTimeout(r, 800));\n");
      child = Bun.spawn([process.execPath, script], { stdout: "ignore", stderr: "ignore" });
      const { bootId, bootEpochMs } = getHostBootIdentity();
      mkdirSync(join(dir, "objects", "lease"), { recursive: true });
      writeFileSync(
        join(dir, "objects", "lease", "exclusive.json"),
        JSON.stringify({
          pid: child.pid,
          bootId,
          bootEpochMs,
          processStartToken: "child-token",
          createdAtMs: Date.now(),
        }),
        { mode: 0o600 },
      );
      const shared = acquireStoreShared(dir, { timeoutMs: 15000 });
      shared.release();
      await child.exited;
    } finally {
      try {
        child?.kill();
      } catch {}
      cleanup(dir);
    }
  });

  test("an old unparsable exclusive file does not block shared", () => {
    const dir = tempDir("lma-lease-torn-");
    try {
      const leaseDir = join(dir, "objects", "lease");
      mkdirSync(leaseDir, { recursive: true });
      const torn = join(leaseDir, "exclusive.json");
      writeFileSync(torn, "");
      const old = (Date.now() - 60_000) / 1000;
      utimesSync(torn, old, old);
      const lease = acquireStoreShared(dir, { timeoutMs: 200 });
      lease.release();
    } finally {
      cleanup(dir);
    }
  });
});
