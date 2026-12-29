import { randomBytes } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  BOOT_EPOCH_TOLERANCE_MS,
  PROCESS_START_TOKEN,
  ensureSafeDir,
  getHostBootIdentity,
  isLockProcessRecordAlive,
  type BootProcessIdentity,
} from "../../core/state-dir.ts";

const LOCK_WAIT_MS = 15_000;
const LOCK_POLL_MS = 25;

interface LockRecord extends BootProcessIdentity {
  createdAtMs?: number;
}

function sleepAsync(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function lockIsAbandoned(lockPath: string, bootEpochMs: number): boolean {
  let raw: LockRecord;
  try {
    raw = JSON.parse(readFileSync(lockPath, "utf8")) as LockRecord;
  } catch {
    try {
      return statSync(lockPath).mtimeMs < bootEpochMs - BOOT_EPOCH_TOLERANCE_MS;
    } catch {
      return false;
    }
  }
  return !isLockProcessRecordAlive(raw);
}

/** Async sibling of `withStateLock` (approvals-lock.ts) for locks held across token refreshes. */
export async function withAsyncStateLock<T>(
  stateDir: string,
  lockFile: string,
  busyMessage: string,
  fn: () => Promise<T>,
): Promise<T> {
  const safeDir = ensureSafeDir(stateDir);
  const lockPath = join(safeDir, lockFile);
  const { bootId, bootEpochMs } = getHostBootIdentity();
  const record = {
    pid: process.pid,
    bootId,
    bootEpochMs,
    processStartToken: PROCESS_START_TOKEN,
    createdAtMs: Date.now(),
  };
  const payload = Buffer.from(JSON.stringify(record), "utf8");
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    let fd: number | null = null;
    let denied: unknown = null;
    try {
      fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      // Windows answers EPERM while the previous holder's lock file is still being deleted.
      if (process.platform === "win32" && code === "EPERM") denied = e;
      else if (code !== "EEXIST") throw e;
    }
    if (fd !== null) {
      try {
        writeSync(fd, payload);
      } finally {
        closeSync(fd);
      }
      try {
        return await fn();
      } finally {
        try {
          const raw = JSON.parse(readFileSync(lockPath, "utf8")) as LockRecord;
          if (
            raw.pid === record.pid &&
            raw.processStartToken === record.processStartToken &&
            raw.createdAtMs === record.createdAtMs
          ) {
            unlinkSync(lockPath);
          }
        } catch {}
      }
    }
    try {
      if (lstatSync(lockPath).isFile() && lockIsAbandoned(lockPath, bootEpochMs)) {
        const dead = `${lockPath}.dead.${randomBytes(6).toString("hex")}`;
        try {
          renameSync(lockPath, dead);
          unlinkSync(dead);
        } catch {}
        continue;
      }
    } catch {}
    if (Date.now() >= deadline) {
      if (denied !== null) throw denied;
      throw new Error(busyMessage);
    }
    await sleepAsync(LOCK_POLL_MS);
  }
}
