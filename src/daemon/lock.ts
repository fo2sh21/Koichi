import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  PROCESS_START_TOKEN,
  getHostBootIdentity,
  initStateDir,
  isLockProcessRecordAlive,
  type BootProcessIdentity,
} from "../core/state-dir.ts";
import { getProcessStartTimeMs } from "../core/process-start.ts";

const PROCESS_START_SKEW_MS = 5000;

export interface DaemonLockRecord extends BootProcessIdentity {
  endpoint: string;
  createdAtMs: number;
}

export interface DaemonLock {
  lockPath: string;
  record: DaemonLockRecord;
  release(): void;
}

export interface DaemonLockLiveOptions {
  readonly processStartMs?: (pid: number) => number | null;
}

export class DaemonAlreadyRunningError extends Error {}

function parseLockRecord(raw: string): DaemonLockRecord | null {
  try {
    const record = JSON.parse(raw) as DaemonLockRecord;
    if (typeof record.pid !== "number" || typeof record.endpoint !== "string") return null;
    return record;
  } catch {
    return null;
  }
}

export function isDaemonLockRecordLive(record: DaemonLockRecord, opts: DaemonLockLiveOptions = {}): boolean {
  if (!isLockProcessRecordAlive(record)) return false;
  if (typeof record.pid !== "number") return false;
  if (typeof record.createdAtMs !== "number" || !Number.isFinite(record.createdAtMs)) return true;
  const lookup = opts.processStartMs ?? getProcessStartTimeMs;
  const startedMs = lookup(record.pid);
  if (startedMs === null) return true;
  return startedMs <= record.createdAtMs + PROCESS_START_SKEW_MS;
}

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
  const record = parseLockRecord(raw);
  return record === null ? null : { lockPath, record };
}

function writeLockFile(lockPath: string, record: DaemonLockRecord): void {
  const fd = openSync(lockPath, "wx", 0o600);
  try {
    writeSync(fd, JSON.stringify(record));
  } finally {
    closeSync(fd);
  }
}

export function acquireDaemonLock(
  stateDirInput: string | undefined,
  endpoint: string,
  opts: DaemonLockLiveOptions = {},
): DaemonLock {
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
    let rawBefore: string | null = null;
    try {
      rawBefore = readFileSync(lockPath, "utf8");
    } catch {}
    const found = rawBefore === null ? null : parseLockRecord(rawBefore);
    if (found !== null && isDaemonLockRecordLive(found, opts)) {
      throw new DaemonAlreadyRunningError(
        `daemon already running (pid ${found.pid}, endpoint ${found.endpoint})`,
      );
    }
    let rawNow: string | null = null;
    try {
      rawNow = readFileSync(lockPath, "utf8");
    } catch {}
    if (rawBefore !== null && rawNow === rawBefore) {
      try {
        unlinkSync(lockPath);
      } catch {}
    }
  }
  throw new Error("daemon lock is contended: could not acquire after stale-lock cleanup");
}
