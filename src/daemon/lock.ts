import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  PROCESS_START_TOKEN,
  getHostBootIdentity,
  initStateDir,
  isLockProcessRecordAlive,
  type BootProcessIdentity,
} from "../core/state-dir.ts";

export interface DaemonLockRecord extends BootProcessIdentity {
  endpoint: string;
  createdAtMs: number;
}

export interface DaemonLock {
  lockPath: string;
  record: DaemonLockRecord;
  release(): void;
}

export class DaemonAlreadyRunningError extends Error {}

export function readDaemonLockRecord(
  stateDirInput: string | undefined,
): { lockPath: string; record: DaemonLockRecord } | null {
  const paths = initStateDir(stateDirInput);
  const lockPath = join(paths.locksDir, "daemon.lock");
  let raw: string;
  try {
    raw = readFileSync(lockPath, "utf8");
  } catch {
    return null;
  }
  try {
    const record = JSON.parse(raw) as DaemonLockRecord;
    if (typeof record.pid !== "number" || typeof record.endpoint !== "string") return null;
    return { lockPath, record };
  } catch {
    return null;
  }
}

function writeLockFile(lockPath: string, record: DaemonLockRecord): void {
  const fd = openSync(lockPath, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify(record));
  } finally {
    closeSync(fd);
  }
}

export function acquireDaemonLock(stateDirInput: string | undefined, endpoint: string): DaemonLock {
  const paths = initStateDir(stateDirInput);
  const lockPath = join(paths.locksDir, "daemon.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    const record: DaemonLockRecord = {
      pid: process.pid,
      ...getHostBootIdentity(),
      processStartToken: PROCESS_START_TOKEN,
      endpoint,
      createdAtMs: Date.now(),
    };
    try {
      writeLockFile(lockPath, record);
      return {
        lockPath,
        record,
        release() {
          let raw: string;
          try {
            raw = readFileSync(lockPath, "utf8");
          } catch {
            return;
          }
          try {
            const current = JSON.parse(raw) as Partial<DaemonLockRecord>;
            if (current.pid === process.pid && current.processStartToken === PROCESS_START_TOKEN) {
              unlinkSync(lockPath);
            }
          } catch {}
        },
      };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      if (code !== "EEXIST") throw e;
    }
    const found = readDaemonLockRecord(stateDirInput);
    if (found && isLockProcessRecordAlive(found.record)) {
      throw new DaemonAlreadyRunningError(
        `daemon already running (pid ${found.record.pid}, endpoint ${found.record.endpoint})`,
      );
    }
    try {
      unlinkSync(lockPath);
    } catch {}
  }
  throw new Error("daemon lock is contended: could not acquire after stale-lock cleanup");
}
