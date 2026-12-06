import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  defaultStateDir,
  ensureSafeDir,
  getHostBootIdentity,
  isLockProcessRecordAlive,
  PROCESS_START_TOKEN,
  type BootProcessIdentity,
} from "../state-dir.ts";

const UNPARSABLE_STALE_MS = 10_000;

export interface StoreLease {
  release(): void;
}

interface StoreLeaseRecord extends BootProcessIdentity {
  pid: number;
  bootId: string;
  bootEpochMs: number;
  processStartToken: string;
  createdAtMs: number;
}

function leaseDir(stateDir: string): string {
  const root = ensureSafeDir(resolve(stateDir));
  return ensureSafeDir(join(ensureSafeDir(join(root, "objects")), "lease"));
}

function leaseDirFor(stateDir: string | undefined): string {
  return leaseDir(resolve(stateDir ?? defaultStateDir()));
}

function makeRecord(): StoreLeaseRecord {
  const { bootId, bootEpochMs } = getHostBootIdentity();
  return {
    pid: process.pid,
    bootId,
    bootEpochMs,
    processStartToken: PROCESS_START_TOKEN,
    createdAtMs: Date.now(),
  };
}

function writeExclusiveJson(path: string, record: StoreLeaseRecord, durable = true): boolean {
  let fd: number;
  try {
    fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException | null)?.code === "EEXIST") return false;
    throw e;
  }
  try {
    writeSync(fd, Buffer.from(JSON.stringify(record), "utf8"));
    if (durable) fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return true;
}

function isLiveLeaseFile(path: string): boolean {
  let st;
  try {
    st = lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException | null)?.code === "ENOENT") return false;
    return true;
  }
  if (st.isSymbolicLink() || !st.isFile()) return true;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as StoreLeaseRecord;
    return isLockProcessRecordAlive(raw);
  } catch {
    return Date.now() - st.mtimeMs < UNPARSABLE_STALE_MS;
  }
}

function unlinkIgnore(path: string): void {
  try {
    unlinkSync(path);
  } catch {}
}

function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function acquireStoreShared(stateDir: string, opts?: { timeoutMs?: number }): StoreLease {
  const dir = leaseDirFor(stateDir);
  const timeoutMs = opts?.timeoutMs ?? 30000;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const name = `shared-${randomBytes(8).toString("hex")}.json`;
    const path = join(dir, name);
    if (!writeExclusiveJson(path, makeRecord(), false)) continue;
    if (!isLiveLeaseFile(join(dir, "exclusive.json"))) {
      let released = false;
      return {
        release() {
          if (released) return;
          released = true;
          unlinkIgnore(path);
        },
      };
    }
    unlinkIgnore(path);
    if (Date.now() >= deadline) {
      throw new Error(`timed out acquiring store shared lease after ${timeoutMs}ms`);
    }
    sleepSyncMs(10);
  }
}

export function tryAcquireStoreExclusive(stateDir: string, opts?: { waitMs?: number }): StoreLease | null {
  const dir = leaseDirFor(stateDir);
  const waitMs = opts?.waitMs ?? 2000;
  const exclusivePath = join(dir, "exclusive.json");
  const record = makeRecord();
  if (!writeExclusiveJson(exclusivePath, record)) {
    if (isLiveLeaseFile(exclusivePath)) return null;
    const deadName = `${exclusivePath}.dead.${randomBytes(6).toString("hex")}`;
    try {
      renameSync(exclusivePath, deadName);
    } catch {}
    try {
      unlinkSync(deadName);
    } catch {}
    if (!writeExclusiveJson(exclusivePath, record)) return null;
  }
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    try {
      const raw = JSON.parse(readFileSync(exclusivePath, "utf8")) as StoreLeaseRecord;
      if (
        raw.pid !== record.pid ||
        raw.processStartToken !== record.processStartToken ||
        raw.createdAtMs !== record.createdAtMs
      ) {
        return;
      }
    } catch {
      return;
    }
    unlinkIgnore(exclusivePath);
  };
  const deadline = Date.now() + waitMs;
  for (;;) {
    let liveFound = false;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      names = [];
    }
    for (const f of names) {
      if (!f.startsWith("shared-") || !f.endsWith(".json")) continue;
      const p = join(dir, f);
      if (isLiveLeaseFile(p)) {
        liveFound = true;
        break;
      }
      unlinkIgnore(p);
    }
    if (!liveFound) {
      return { release };
    }
    if (Date.now() >= deadline) {
      release();
      return null;
    }
    sleepSyncMs(10);
  }
}
