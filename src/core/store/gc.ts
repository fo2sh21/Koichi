import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type { SqlDb as Database } from "../sqlite.ts";
import {
  ensureSafeDir,
  existingStateSubdir,
  writeTmpThenRename,
} from "../state-dir.ts";
import {
  readPackSlice,
  readPackTrailer,
  bumpStoreGeneration,
  rebuildPackIndex,
  writePack,
  type ObjectKind,
  type PackKind,
} from "./packs.ts";
import { tryAcquireStoreExclusive } from "./store-lease.ts";
import { expireCheckpoints } from "./retention.ts";
import { collectRoots } from "./gc-roots.ts";
import { listJournalsLenient } from "./restore-journal.ts";

export interface GcReport {
  skipped?: "lease_busy" | "journal_live";
  marked: number;
  swept: number;
  packsDeleted: number;
  packsRewritten: number;
  bytesFreed: number;
  generation: number;
}

export interface RunStoreGcOptions {
  nowMs?: number;
  graceMs?: number;
  dryRun?: boolean;
}

const DEFAULT_GRACE_MS = 24 * 60 * 60 * 1000;
const MARKS_FILE = "gc-marks.json";
const MAGIC = "KPACK001";
const FOOTER_BYTES = 16;
const HASH_RE = /^[0-9a-f]{64}$/;

interface ScannedObject {
  hash: string;
  offset: number;
  length: number;
  kind: ObjectKind;
}

interface ScannedPack {
  file: string;
  kind: PackKind;
  mtimeMs: number;
  size: number;
  objects: ScannedObject[];
}


function scanPacks(packsDir: string): { packs: ScannedPack[]; indexed: Map<string, ScannedPack> } {
  let names: string[];
  try {
    names = readdirSync(packsDir).filter((f) => f.endsWith(".pack")).sort();
  } catch {
    return { packs: [], indexed: new Map() };
  }
  const packs: ScannedPack[] = [];
  const indexed = new Map<string, ScannedPack>();
  for (const name of names) {
    const file = join(packsDir, name);
    let st;
    try {
      st = statSync(file);
    } catch {
      continue;
    }
    let trailer;
    try {
      trailer = readPackTrailer(file);
    } catch {
      continue;
    }
    const pack: ScannedPack = {
      file,
      kind: trailer.kind,
      mtimeMs: st.mtimeMs,
      size: st.size,
      objects: trailer.objects,
    };
    packs.push(pack);
    for (const o of trailer.objects) {
      if (!indexed.has(o.hash)) indexed.set(o.hash, pack);
    }
  }
  return { packs, indexed };
}

function readGeneration(stateDir: string): number {
  try {
    const raw = readFileSync(join(stateDir, "objects", "gc-generation"), "utf8");
    const n = Number(raw.trim());
    if (!Number.isSafeInteger(n) || n < 0) return 0;
    return n;
  } catch {
    return 0;
  }
}

function readMarks(marksPath: string): Record<string, number> {
  try {
    const parsed = JSON.parse(readFileSync(marksPath, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (HASH_RE.test(k) && typeof v === "number" && Number.isSafeInteger(v) && v >= 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}


export function runStoreGc(db: Database, stateDir: string, opts?: RunStoreGcOptions): GcReport {
  if (!opts?.dryRun) return runGc(db, stateDir, opts);
  db.exec("SAVEPOINT gc_dry_run");
  try {
    return runGc(db, stateDir, opts);
  } finally {
    db.exec("ROLLBACK TO gc_dry_run");
    db.exec("RELEASE gc_dry_run");
  }
}

function runGc(db: Database, stateDir: string, opts?: RunStoreGcOptions): GcReport {
  const nowMs = opts?.nowMs ?? Date.now();
  const graceMs = opts?.graceMs ?? DEFAULT_GRACE_MS;
  const dryRun = opts?.dryRun ?? false;
  let journalsLive = false;
  try {
    journalsLive = listJournalsLenient(stateDir).journals.length > 0;
  } catch {
    journalsLive = true;
  }
  if (journalsLive) {
    return {
      skipped: "journal_live",
      marked: 0,
      swept: 0,
      packsDeleted: 0,
      packsRewritten: 0,
      bytesFreed: 0,
      generation: readGeneration(resolve(stateDir)),
    };
  }
  expireCheckpoints(db, nowMs);
  const lease = tryAcquireStoreExclusive(stateDir);
  if (!lease) {
    return {
      skipped: "lease_busy",
      marked: 0,
      swept: 0,
      packsDeleted: 0,
      packsRewritten: 0,
      bytesFreed: 0,
      generation: readGeneration(resolve(stateDir)),
    };
  }
  try {
    try {
      rebuildPackIndex(stateDir);
    } catch {
    }
    const roots = collectRoots(db, stateDir);
    const packsDir = existingStateSubdir(stateDir, "objects", "packs");
    const generation = readGeneration(resolve(stateDir));
    if (packsDir === null) {
      return { marked: 0, swept: 0, packsDeleted: 0, packsRewritten: 0, bytesFreed: 0, generation };
    }
    const { packs, indexed } = scanPacks(packsDir);
    const cutoff = nowMs - graceMs;
    const dead = new Set<string>();
    const newestPackMs = new Map<string, number>();
    for (const pack of packs) {
      for (const o of pack.objects) newestPackMs.set(o.hash, Math.max(newestPackMs.get(o.hash) ?? 0, pack.mtimeMs));
    }
    for (const hash of indexed.keys()) {
      if (!roots.has(hash) && newestPackMs.get(hash)! < cutoff) dead.add(hash);
    }
    const objectsDir = existingStateSubdir(stateDir, "objects") ?? ensureSafeDir(join(resolve(stateDir), "objects"));
    const marksPath = join(objectsDir, MARKS_FILE);
    const marks = readMarks(marksPath);
    const nextMarks: Record<string, number> = {};
    for (const hash of dead) nextMarks[hash] = marks[hash] ?? nowMs;
    const sweep = new Set<string>();
    for (const hash of dead) {
      if (nextMarks[hash]! <= cutoff) sweep.add(hash);
    }
    for (const hash of sweep) delete nextMarks[hash];
    let packsDeleted = 0;
    let packsRewritten = 0;
    let bytesFreed = 0;
    let removed = 0;
    if (!dryRun) {
      writeTmpThenRename(
        join(objectsDir, `.tmp-${MARKS_FILE}-${process.pid}`),
        marksPath,
        Buffer.from(JSON.stringify(nextMarks), "utf8"),
        0o600,
      );
    }
    if (sweep.size > 0 && !dryRun) {
      for (const pack of packs) {
        const live = pack.objects.filter((o) => !sweep.has(o.hash));
        const sweptObjs = pack.objects.filter((o) => sweep.has(o.hash));
        if (live.length === 0 && pack.objects.length > 0) {
          try {
            unlinkSync(pack.file);
          } catch {
            continue;
          }
          packsDeleted++;
          removed += pack.objects.length;
          bytesFreed += pack.size;
        } else if (sweptObjs.length > 0) {
          const totalBytes = pack.objects.reduce((n, o) => n + o.length, 0);
          const sweptBytes = sweptObjs.reduce((n, o) => n + o.length, 0);
          if (sweptBytes * 2 > totalBytes) {
            const liveObjects = live.map((o) => ({
              hash: o.hash,
              kind: o.kind,
              data: readPackSlice(pack.file, o.offset, o.length),
            }));
            const packId = writePack(stateDir, pack.kind, liveObjects, { allowExisting: true });
            if (packId === null) continue;
            let newSize = 0;
            try {
              newSize = statSync(join(packsDir, `${packId}.pack`)).size;
            } catch {
            }
            try {
              unlinkSync(pack.file);
            } catch {
              continue;
            }
            packsDeleted++;
            packsRewritten++;
            removed += sweptObjs.length;
            bytesFreed += Math.max(0, pack.size - newSize);
          }
        } else if (pack.objects.length === 0) {
          try {
            unlinkSync(pack.file);
          } catch {
            continue;
          }
          packsDeleted++;
          bytesFreed += pack.size;
        }
      }
    }
    if (!dryRun && (packsDeleted > 0 || packsRewritten > 0)) {
      const nextGeneration = bumpStoreGeneration(stateDir);
      try {
        rebuildPackIndex(stateDir);
      } catch {
      }
      return {
        marked: Object.keys(nextMarks).length,
        swept: removed,
        packsDeleted,
        packsRewritten,
        bytesFreed,
        generation: nextGeneration,
      };
    }
    if (!dryRun && sweep.size > 0 && packsDeleted === 0) {
      try {
        rebuildPackIndex(stateDir);
      } catch {
      }
    }
    return {
      marked: Object.keys(nextMarks).length,
      swept: dryRun ? sweep.size : removed,
      packsDeleted,
      packsRewritten,
      bytesFreed,
      generation,
    };
  } finally {
    lease.release();
  }
}
