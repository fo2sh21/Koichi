import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  statSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import type { SqlDb as Database } from "../sqlite.ts";
import { ensureSafeDir, existingStateSubdir, sha256Hex } from "../state-dir.ts";
import { bumpStoreGeneration, readObject, readPackSlice, readPackTrailer, rebuildPackIndex, type ObjectKind } from "./packs.ts";
import { tryAcquireStoreExclusive } from "./store-lease.ts";
import { parseTree } from "./tree.ts";

export interface StoreVerifyReport {
  packs: number;
  objects: number;
  badPacks: string[];
  badObjects: string[];
  missing: Array<{ checkpointId: number; hash: string }>;
  quarantined: string[];
}

const MAGIC = "KPACK001";
const FOOTER_BYTES = 16;
const HASH_RE = /^[0-9a-f]{64}$/;

interface TrailerObject {
  hash: string;
  offset: number;
  length: number;
}



function listPackFiles(stateDir: string): string[] {
  const packsDir = existingStateSubdir(stateDir, "objects", "packs");
  if (packsDir === null) return [];
  let names: string[];
  try {
    names = readdirSync(packsDir).filter((f) => f.endsWith(".pack")).sort();
  } catch {
    return [];
  }
  return names.map((f) => join(packsDir, f));
}

function collectMissing(
  db: Database,
  stateDir: string,
  out: Array<{ checkpointId: number; hash: string }>,
): void {
  const rows = db.query(
    "SELECT id, tree_ref FROM checkpoints WHERE expired_at IS NULL AND tree_ref IS NOT NULL",
  ).all() as { id: number; tree_ref: string }[];
  for (const row of rows) {
    if (typeof row.tree_ref !== "string" || !HASH_RE.test(row.tree_ref)) continue;
    const seen = new Set<string>();
    const record = (hash: string): void => {
      if (seen.has(hash)) return;
      seen.add(hash);
      out.push({ checkpointId: row.id, hash });
    };
    const visited = new Set<string>();
    const stack: string[] = [row.tree_ref];
    while (stack.length > 0) {
      const hash = stack.pop()!;
      if (visited.has(hash)) continue;
      visited.add(hash);
      let entries;
      try {
        const obj = readObject(stateDir, hash);
        if (obj.kind !== "tree") {
          record(hash);
          continue;
        }
        entries = parseTree(obj.data);
      } catch {
        record(hash);
        continue;
      }
      for (const entry of entries) {
        if (entry.kind === "f" && entry.hash !== null) {
          try {
            readObject(stateDir, entry.hash);
          } catch {
            record(entry.hash);
          }
        } else if (entry.kind === "t" && entry.hash !== null) {
          if (!visited.has(entry.hash)) stack.push(entry.hash);
        }
      }
    }
  }
}

export function verifyStore(db: Database, stateDir: string, opts?: { repair?: boolean }): StoreVerifyReport {
  const repair = opts?.repair ?? false;
  try {
    rebuildPackIndex(stateDir);
  } catch {
  }
  const packFiles = listPackFiles(stateDir);
  const badPacks: string[] = [];
  const badObjects: string[] = [];
  let objects = 0;
  for (const packFile of packFiles) {
    let trailer;
    try {
      trailer = readPackTrailer(packFile);
    } catch {
      badPacks.push(packFile);
      continue;
    }
    objects += trailer.objects.length;
    for (const o of trailer.objects) {
      let data: Buffer;
      try {
        data = readPackSlice(packFile, o.offset, o.length);
      } catch {
        badObjects.push(o.hash);
        continue;
      }
      if (sha256Hex(data) !== o.hash) badObjects.push(o.hash);
    }
  }
  const missing: Array<{ checkpointId: number; hash: string }> = [];
  collectMissing(db, stateDir, missing);
  const quarantined: string[] = [];
  if (repair) {
    if (badPacks.length > 0) {
      const lease = tryAcquireStoreExclusive(stateDir);
      if (!lease) throw new Error("store busy: exclusive lease held");
      try {
        const objectsDir = ensureSafeDir(join(resolve(stateDir), "objects"));
        const quarantineDir = ensureSafeDir(join(objectsDir, "quarantine"));
        for (const packFile of badPacks) {
          const base = basename(packFile);
          let dest = join(quarantineDir, base);
          try {
            statSync(dest);
            dest = join(quarantineDir, `${base}.${Date.now()}`);
          } catch {
          }
          renameSync(packFile, dest);
          quarantined.push(dest);
        }
        bumpStoreGeneration(stateDir);
        rebuildPackIndex(stateDir);
      } finally {
        lease.release();
      }
    }
  }
  return { packs: packFiles.length, objects, badPacks, badObjects, missing, quarantined };
}
