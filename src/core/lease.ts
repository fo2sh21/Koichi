import type { SqlDb as Database } from "./sqlite.ts";

type Statement = ReturnType<Database["query"]>;
import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { appendEvent, finishRun, readRun, withEventTransaction } from "./event-log.ts";
import {
  ensureStateSubdir,
  BOOT_EPOCH_TOLERANCE_MS,
  getHostBootIdentity,
  isLockProcessRecordAlive,
  PROCESS_START_TOKEN,
  readManifest,
  sha256Hex,
  writeManifest,
  writeTmpThenRename,
} from "./state-dir.ts";
import { containedIn, hashCanonicalPath, isSecretPath, isSelfConfigPath, norm, rootRealOf } from "../tools/contracts.ts";

const stmtCache = new WeakMap<Database, Map<string, Statement>>();

function cachedQuery(db: Database, sql: string): Statement {
  let perDb = stmtCache.get(db);
  if (!perDb) {
    perDb = new Map();
    stmtCache.set(db, perDb);
  }
  let stmt = perDb.get(sql);
  if (!stmt) {
    stmt = db.query(sql);
    perDb.set(sql, stmt);
  }
  return stmt;
}

const MUTEX_STALE_MS = 10_000;

export class WorkspaceLeaseConflictError extends Error {
  readonly holdingRunId: string;
  readonly holdingPid: number;
  readonly rootReal: string;

  constructor(holdingRunId: string, holdingPid: number, rootReal: string) {
    super(
      `workspace lease conflict: root ${rootReal} overlaps active lease held by run ${holdingRunId} (pid=${holdingPid})`,
    );
    this.name = "WorkspaceLeaseConflictError";
    this.holdingRunId = holdingRunId;
    this.holdingPid = holdingPid;
    this.rootReal = rootReal;
  }
}

export interface LockRecord {
  nonce: string;
  runId: string;
  rootHash: string;
  manifestRef: string;
  pid: number;
  bootId: string;
  bootEpochMs: number;
  processStartToken: string;
  createdAtMs: number;
  supersededByNonce?: string;
}

export interface AcquiredWorkspaceLease {
  stateDir: string;
  locks: {
    rootReal: string;
    rootHash: string;
    lockPath: string;
    nonce: string;
    ownerLeaseAcquiredEventId: number;
  }[];
}

function isLockHolderAlive(rec: LockRecord): boolean {
  if (rec.supersededByNonce) return false;
  return isLockProcessRecordAlive(rec);
}

// The mutex is not synced, so a power cut can leave it empty: only a file older than this boot is then abandoned.
function isAbandonedMutex(mutexPath: string, bootEpochMs: number): boolean {
  const text = readFileSync(mutexPath, "utf8");
  let raw: LockRecord;
  try {
    raw = JSON.parse(text) as LockRecord;
  } catch {
    return statSync(mutexPath).mtimeMs < bootEpochMs - BOOT_EPOCH_TOLERANCE_MS;
  }
  return Date.now() - (raw.createdAtMs ?? 0) > MUTEX_STALE_MS && !isLockHolderAlive(raw);
}

function withLocksMutex<T>(stateDirInput: string | undefined, fn: (locksDir: string, stateDir: string) => T): T {
  const locksDir = ensureStateSubdir(stateDirInput, "locks");
  const stateDir = dirname(locksDir);
  const mutexPath = join(locksDir, "locks.mutex");
  const { bootId, bootEpochMs } = getHostBootIdentity();
  const maxAttempts = 50;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let acquiredMutex = false;
    try {
      const fd = openSync(mutexPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        const payload = JSON.stringify({
          pid: process.pid,
          bootId,
          bootEpochMs,
          processStartToken: PROCESS_START_TOKEN,
          createdAtMs: Date.now(),
        });
        writeSync(fd, Buffer.from(payload, "utf8"));
      } finally {
        closeSync(fd);
      }
      acquiredMutex = true;
    } catch {
      try {
        if (existsSync(mutexPath)) {
          if (isAbandonedMutex(mutexPath, bootEpochMs)) {
            const deadClaim = `${mutexPath}.dead.${randomBytes(6).toString("hex")}`;
            try {
              renameSync(mutexPath, deadClaim);
              unlinkSync(deadClaim);
            } catch {}
            continue;
          }
        }
      } catch {}
      sleepSyncMs(10);
      continue;
    }

    if (acquiredMutex) {
      try {
        return fn(locksDir, stateDir);
      } finally {
        try {
          unlinkSync(mutexPath);
        } catch {}
      }
    }
  }
  throw new Error("timed out acquiring locks.mutex");
}

function writeAtomicLockFile(locksDir: string, targetLockPath: string, record: LockRecord): void {
  const tmp = join(locksDir, `.tmp-lock-${randomBytes(8).toString("hex")}`);
  const data = Buffer.from(JSON.stringify(record), "utf8");
  writeTmpThenRename(tmp, targetLockPath, data, 0o600);
}

export interface AcquireLeaseOptions {
  stateDir?: string;
  forceStaleTakeover?: boolean;
}

export function acquireWorkspaceLease(
  db: Database,
  runId: string,
  roots: readonly string[],
  opts: AcquireLeaseOptions = {},
): AcquiredWorkspaceLease {
  const canonicalRoots = Array.from(
    new Set(
      roots.map((r) => {
        const resolved = rootRealOf(r);
        if (!resolved) throw new Error(`workspace lease root unreachable: ${r}`);
        return resolved;
      }),
    ),
  ).sort((a, b) => norm(a).localeCompare(norm(b)));

  return withLocksMutex(opts.stateDir, (locksDir, stateDir) => {
    const existingFiles = readdirSync(locksDir).filter((f) => f.endsWith(".lock") && f !== "daemon.lock");
    const activeLocks: { file: string; path: string; rec: LockRecord; rootReal: string }[] = [];

    for (const f of existingFiles) {
      const p = join(locksDir, f);
      let lst;
      try {
        lst = lstatSync(p);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT") continue;
        throw new Error(`failed to stat workspace lockfile ${f}: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error(`unsafe non-regular workspace lockfile encountered: ${f}`);
      }
      let rec: LockRecord;
      try {
        rec = JSON.parse(readFileSync(p, "utf8")) as LockRecord;
      } catch (e) {
        throw new Error(`corrupt workspace lockfile ${f}: ${e instanceof Error ? e.message : String(e)}`);
      }
      if (rec.supersededByNonce) continue;
      if (typeof rec.manifestRef !== "string" || typeof rec.runId !== "string" || typeof rec.nonce !== "string") {
        throw new Error(`invalid workspace lockfile schema in ${f}`);
      }
      const mf = readManifest<{ rootReal: string }>(stateDir, rec.manifestRef);
      activeLocks.push({ file: f, path: p, rec, rootReal: mf.rootReal });
    }

    const acquired: AcquiredWorkspaceLease["locks"] = [];
    const createdLockPaths: string[] = [];
    const overwrittenTombstones: { path: string; previous: LockRecord }[] = [];
    const { bootId, bootEpochMs } = getHostBootIdentity();

    const rollbackPhysicalLocks = () => {
      for (const lp of createdLockPaths) {
        try {
          if (existsSync(lp)) unlinkSync(lp);
        } catch {}
      }
      for (const t of overwrittenTombstones) {
        try {
          writeAtomicLockFile(locksDir, t.path, t.previous);
        } catch {}
      }
    };

    try {
      for (const rootReal of canonicalRoots) {
        const rootHash = hashCanonicalPath(rootReal);
        const manifestRef = writeManifest(stateDir, { rootReal, rootHash });
        const nonce = randomBytes(16).toString("hex");
        const supersededNonces: string[] = [];

        for (const existing of activeLocks) {
          if (containedIn(rootReal, existing.rootReal) || containedIn(existing.rootReal, rootReal)) {
            if (existing.rec.runId === runId && existing.rec.pid === process.pid) {
              try {
                unlinkSync(existing.path);
              } catch {}
              continue;
            }
            const alive = isLockHolderAlive(existing.rec);
            if (alive && !opts.forceStaleTakeover) {
              rollbackPhysicalLocks();
              throw new WorkspaceLeaseConflictError(existing.rec.runId, existing.rec.pid, rootReal);
            }
            // Overwrite the superseded lockfile with a tombstone rather than unlinking so the old holder observes its own lease was superseded.
            const tombstone: LockRecord = {
              ...existing.rec,
              supersededByNonce: nonce,
            };
            overwrittenTombstones.push({ path: existing.path, previous: existing.rec });
            writeAtomicLockFile(locksDir, existing.path, tombstone);
            supersededNonces.push(existing.rec.nonce);
          }
        }

        const lockPath = join(locksDir, `lease-${rootHash.slice(0, 16)}-${nonce.slice(0, 12)}.lock`);
        const record: LockRecord = {
          nonce,
          runId,
          rootHash,
          manifestRef,
          pid: process.pid,
          bootId,
          bootEpochMs,
          processStartToken: PROCESS_START_TOKEN,
          createdAtMs: Date.now(),
        };
        writeAtomicLockFile(locksDir, lockPath, record);
        createdLockPaths.push(lockPath);

        const ev = appendEvent(
          db,
          runId,
          "lease.taken",
          {
            leaseNonce: nonce,
            holderId: `${process.pid}:${runId}`,
            rootHash,
            manifestRef,
            supersededNonces,
          },
          { actor: "kernel" },
        );

        acquired.push({
          rootReal,
          rootHash,
          lockPath,
          nonce,
          ownerLeaseAcquiredEventId: ev.id,
        });
      }
    } catch (e) {
      rollbackPhysicalLocks();
      throw e;
    }

    return { stateDir, locks: acquired };
  });
}

export function releaseWorkspaceLease(db: Database, runId: string, lease: AcquiredWorkspaceLease | null): void {
  if (!lease || lease.locks.length === 0) return;
  withLocksMutex(lease.stateDir, () => {
    for (let i = lease.locks.length - 1; i >= 0; i--) {
      const l = lease.locks[i];
      try {
        if (existsSync(l.lockPath)) {
          const rec = JSON.parse(readFileSync(l.lockPath, "utf8")) as LockRecord;
          if (!rec.supersededByNonce && rec.nonce === l.nonce) {
            unlinkSync(l.lockPath);
          }
        }
      } catch {}
      try {
        appendEvent(
          db,
          runId,
          "lease.released",
          { leaseNonce: l.nonce, rootHash: l.rootHash },
          { actor: "kernel" },
        );
      } catch {}
    }
  });
}

/** Reads lockfiles and later lease.taken events; writes nothing. */
export function checkWritePathFence(
  db: Database,
  runId: string,
  lease: AcquiredWorkspaceLease,
): { ok: true } | { ok: false; nonce: string; detail: string } {
  for (const l of lease.locks) {
    if (!existsSync(l.lockPath)) {
      return { ok: false, nonce: l.nonce, detail: "lockfile_missing" };
    }
    try {
      const lst = lstatSync(l.lockPath);
      if (lst.isSymbolicLink() || !lst.isFile()) {
        return { ok: false, nonce: l.nonce, detail: "lockfile_corrupt" };
      }
      const rec = JSON.parse(readFileSync(l.lockPath, "utf8")) as LockRecord;
      if (rec.nonce !== l.nonce || rec.supersededByNonce) {
        return { ok: false, nonce: l.nonce, detail: `lockfile_superseded_by_${rec.supersededByNonce ?? "other"}` };
      }
    } catch {
      return { ok: false, nonce: l.nonce, detail: "lockfile_unreadable" };
    }

    const laterLeaseEvents = cachedQuery(
      db,
      "SELECT id, run_id, payload FROM events WHERE id > ? AND kind = 'lease.taken' ORDER BY id ASC",
    ).all(l.ownerLeaseAcquiredEventId) as { id: number; run_id: string; payload: string }[];

    for (const ev of laterLeaseEvents) {
      if (ev.run_id === runId) continue;
      try {
        const p = JSON.parse(ev.payload) as {
          manifestRef?: string;
          rootHash?: string;
          supersededNonces?: string[];
        };
        if (Array.isArray(p.supersededNonces) && p.supersededNonces.includes(l.nonce)) {
          return { ok: false, nonce: l.nonce, detail: `db_superseded_by_event_${ev.id}` };
        }
        if (p.rootHash === l.rootHash) {
          return { ok: false, nonce: l.nonce, detail: `db_same_root_taken_${ev.id}` };
        }
        if (typeof p.manifestRef === "string") {
          let otherMf: { rootReal: string };
          try {
            otherMf = readManifest<{ rootReal: string }>(lease.stateDir, p.manifestRef);
          } catch {
            // Acquisition fails closed on an unreadable manifest, so the fence must too.
            return { ok: false, nonce: l.nonce, detail: `db_lease_manifest_unreadable_${ev.id}` };
          }
          if (containedIn(l.rootReal, otherMf.rootReal) || containedIn(otherMf.rootReal, l.rootReal)) {
            return { ok: false, nonce: l.nonce, detail: `db_overlapping_root_taken_${ev.id}` };
          }
        }
      } catch {}
    }
  }

  return { ok: true };
}

export function verifyWritePathFence(
  db: Database,
  runId: string,
  lease: AcquiredWorkspaceLease,
  approvedEventId?: number,
  proposalId?: number,
): { ok: true } | { ok: false; reason: string } {
  const fence = checkWritePathFence(db, runId, lease);
  return fence.ok ? fence : recordFenceLost(db, runId, fence.nonce, fence.detail, approvedEventId, proposalId);
}

const TERMINAL_RUN_STATUSES = ["succeeded", "failed", "cancelled", "timed_out", "interrupted", "done_unverified"];

function failRunAfterFenceLoss(db: Database, runId: string, leaseNonce: string, detail: string): void {
  try {
    appendEvent(db, runId, "lease.lost", { leaseNonce, reason: "lease_superseded", detail }, { actor: "kernel" });
  } catch {}
  try {
    const row = cachedQuery(db, "SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
    if (row && !TERMINAL_RUN_STATUSES.includes(row.status)) {
      finishRun(db, runId, "run.failed", { reason: "lease_superseded", detail }, "failed", { actor: "kernel" });
    }
  } catch {}
}

export function recordFenceLost(
  db: Database,
  runId: string,
  leaseNonce: string,
  detail: string,
  approvedEventId?: number,
  proposalId?: number,
): { ok: false; reason: string } {
  try {
    withEventTransaction(db, () => {
      const existingEvents = readRun(db, runId);
      const alreadyUnconfirmed =
        approvedEventId !== undefined &&
        existingEvents.some((e) => {
          if (e.kind !== "unconfirmed_effect") return false;
          if (e.parent_id === approvedEventId) return true;
          try {
            const p = JSON.parse(e.payload) as { approvedEventId?: number; proposalId?: number };
            return p.approvedEventId === approvedEventId || (proposalId !== undefined && p.proposalId === proposalId);
          } catch {
            return false;
          }
        });
      if (approvedEventId !== undefined && !alreadyUnconfirmed) {
        appendEvent(
          db,
          runId,
          "unconfirmed_effect",
          {
            approvedEventId,
            proposalId: proposalId ?? null,
            reason: "lease_superseded",
            detail,
          },
          { parentId: approvedEventId, actor: "kernel" },
        );
      }
      appendEvent(db, runId, "lease.lost", { leaseNonce, reason: "lease_superseded", detail }, { actor: "kernel" });
      const row = cachedQuery(db, "SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
      if (
        row &&
        !TERMINAL_RUN_STATUSES.includes(row.status)
      ) {
        finishRun(db, runId, "run.failed", { reason: "lease_superseded", detail }, "failed", { actor: "kernel" });
      }
    });
  } catch {
    failRunAfterFenceLoss(db, runId, leaseNonce, detail);
  }
  return { ok: false, reason: `lease_superseded (${detail})` };
}

export interface WorldFingerprintEntry {
  abs: string;
  absHash: string;
  existed: boolean;
  sha256: string | null;
  size: number | null;
  mtimeMs: number | null;
}

export interface PauseSnapshotManifest {
  runId: string;
  createdAtMs: number;
  entries: WorldFingerprintEntry[];
  worldFingerprint: string;
}

export function computeWorldFingerprintForPaths(
  paths: readonly string[],
  stateDir?: string,
  harnessRoot?: string,
): { entries: WorldFingerprintEntry[]; worldFingerprint: string } {
  const unique = Array.from(new Set(paths)).sort((a, b) => norm(a).localeCompare(norm(b)));
  const entries: WorldFingerprintEntry[] = [];
  for (const abs of unique) {
    if (isSecretPath(abs, stateDir) || isSelfConfigPath(abs, harnessRoot)) continue;
    const absHash = hashCanonicalPath(abs);
    if (!existsSync(abs)) {
      entries.push({ abs, absHash, existed: false, sha256: null, size: null, mtimeMs: null });
      continue;
    }
    try {
      const lst = lstatSync(abs);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink > 1) continue;
      const st = statSync(abs);
      const buf = readFileSync(abs);
      entries.push({
        abs,
        absHash,
        existed: true,
        sha256: sha256Hex(buf),
        size: st.size,
        mtimeMs: st.mtimeMs,
      });
    } catch {}
  }
  const worldFingerprint = sha256Hex(
    JSON.stringify(entries.map((e) => ({ absHash: e.absHash, existed: e.existed, sha256: e.sha256, size: e.size }))),
  );
  return { entries, worldFingerprint };
}

export function capturePauseSnapshot(
  db: Database,
  runId: string,
  trackedPaths: readonly string[],
  stateDir?: string,
  harnessRoot?: string,
): { pauseSnapshotRef: string; worldFingerprint: string } {
  const { entries, worldFingerprint } = computeWorldFingerprintForPaths(trackedPaths, stateDir, harnessRoot);
  const manifest: PauseSnapshotManifest = {
    runId,
    createdAtMs: Date.now(),
    entries,
    worldFingerprint,
  };
  const pauseSnapshotRef = writeManifest(stateDir, manifest);
  appendEvent(
    db,
    runId,
    "pause.snapshot",
    {
      pauseSnapshotRef,
      worldFingerprint,
      fileCount: entries.length,
    },
    { actor: "kernel" },
  );
  return { pauseSnapshotRef, worldFingerprint };
}

export function verifyPauseSnapshotOnResume(
  db: Database,
  runId: string,
  stateDir: string | undefined,
  opts: { ackDrift?: boolean; kernelAck?: boolean; harnessRoot?: string } = {},
): { ok: true; pauseSnapshotRef?: string; changedPaths?: string[] } | { ok: false; driftedPaths: string[] } {
  const events = readRun(db, runId);
  let latestSnapshotRef: string | null = null;
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].kind === "pause.snapshot" && events[i].actor === "kernel") {
      try {
        const p = JSON.parse(events[i].payload) as { pauseSnapshotRef?: string };
        if (typeof p.pauseSnapshotRef === "string") {
          latestSnapshotRef = p.pauseSnapshotRef;
          break;
        }
      } catch {}
    }
  }
  if (!latestSnapshotRef) return { ok: true };

  const mf = readManifest<PauseSnapshotManifest>(stateDir, latestSnapshotRef);
  const trackedPaths = mf.entries.map((e) => e.abs);
  const current = computeWorldFingerprintForPaths(trackedPaths, stateDir, opts.harnessRoot);
  const currentByHash = new Map(current.entries.map((e) => [e.absHash, e]));
  const driftedPaths: string[] = [];

  for (const prev of mf.entries) {
    const now = currentByHash.get(prev.absHash);
    if (!now || now.existed !== prev.existed || now.sha256 !== prev.sha256) {
      driftedPaths.push(prev.abs);
    }
  }

  if (driftedPaths.length === 0) {
    return { ok: true, pauseSnapshotRef: latestSnapshotRef };
  }

  // Once a person was asked about this drift, only a person's answer clears it.
  const askedPerson = events.findLastIndex((e) => e.kind === "pause.drift_detected") > events.findLastIndex((e) => e.kind === "ask.resolved");
  if (!opts.ackDrift && opts.kernelAck && !askedPerson) {
    appendEvent(
      db,
      runId,
      "loop.warn",
      { reason: "files_changed_while_paused", previousSnapshotRef: latestSnapshotRef, driftedPathHashes: driftedPaths.map((p) => hashCanonicalPath(p)) },
      { actor: "kernel" },
    );
    const fresh = capturePauseSnapshot(db, runId, trackedPaths, stateDir, opts.harnessRoot);
    return { ok: true, pauseSnapshotRef: fresh.pauseSnapshotRef, changedPaths: driftedPaths };
  }

  if (!opts.ackDrift) {
    // Keep runs.status = 'paused' and preserve pauseSnapshotRef so a retry without ackDrift still sees the original baseline.
    appendEvent(
      db,
      runId,
      "pause.drift_detected",
      {
        pauseSnapshotRef: latestSnapshotRef,
        expectedFingerprint: mf.worldFingerprint,
        actualFingerprint: current.worldFingerprint,
        driftedPathHashes: driftedPaths.map((p) => hashCanonicalPath(p)),
      },
      { actor: "kernel" },
    );
    return { ok: false, driftedPaths };
  }

  appendEvent(
    db,
    runId,
    "ask.resolved",
    { ackDrift: true, previousSnapshotRef: latestSnapshotRef },
    { actor: "user" },
  );
  const fresh = capturePauseSnapshot(db, runId, trackedPaths, stateDir, opts.harnessRoot);
  return { ok: true, pauseSnapshotRef: fresh.pauseSnapshotRef };
}

/** Bun.sleepSync does not exist on Node. */
function sleepSyncMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
