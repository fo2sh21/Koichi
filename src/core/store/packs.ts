import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import {
  defaultStateDir,
  ensureSafeDir,
  existingStateSubdir,
  sha256Hex,
  writeTmpThenRename,
} from "../state-dir.ts";

export type ObjectKind = "blob" | "tree";
export type PackKind = ObjectKind | "mixed";

export interface PackObject {
  hash: string;
  kind: ObjectKind;
  data: Buffer;
}

export const SNAPSHOT_MAX_BYTES = 10 * 1024 * 1024;

const MAGIC = "KPACK001";
const FOOTER_BYTES = 16;
const HASH_RE = /^[0-9a-f]{64}$/;

interface IndexEntry {
  packFile: string;
  offset: number;
  length: number;
  kind: ObjectKind;
}

interface TrailerObject {
  hash: string;
  offset: number;
  length: number;
  kind: ObjectKind;
}

const indexes = new Map<string, Map<string, IndexEntry>>();
const builtDirs = new Set<string>();
const indexGenerations = new Map<string, number>();
const realKeys = new Map<string, string>();

function indexKey(stateDir: string | undefined): string {
  const raw = resolve(stateDir ?? defaultStateDir());
  const known = realKeys.get(raw);
  if (known !== undefined) return known;
  try {
    const real = realpathSync(raw);
    realKeys.set(raw, real);
    return real;
  } catch {
    return raw;
  }
}

function isTrailerObject(value: unknown, dataLength: number): value is TrailerObject {
  if (typeof value !== "object" || value === null) return false;
  const v = value as { hash: unknown; offset: unknown; length: unknown };
  return (
    typeof v.hash === "string" &&
    HASH_RE.test(v.hash) &&
    typeof v.offset === "number" &&
    Number.isSafeInteger(v.offset) &&
    v.offset >= 0 &&
    typeof v.length === "number" &&
    Number.isSafeInteger(v.length) &&
    v.length >= 0 &&
    v.offset + v.length <= dataLength
  );
}

export function readPackTrailer(packFile: string): { kind: PackKind; objects: TrailerObject[] } {
  const st = lstatSync(packFile);
  if (st.isSymbolicLink() || !st.isFile() || st.size < FOOTER_BYTES) {
    throw new Error(`bad pack file: ${packFile}`);
  }
  const fd = openSync(packFile, constants.O_RDONLY);
  try {
    const foot = Buffer.alloc(FOOTER_BYTES);
    readSync(fd, foot, 0, FOOTER_BYTES, st.size - FOOTER_BYTES);
    const trailerLength = Number(foot.readBigUInt64BE(0));
    if (foot.subarray(8, 16).toString("ascii") !== MAGIC) {
      throw new Error(`bad pack magic: ${packFile}`);
    }
    if (!Number.isSafeInteger(trailerLength) || trailerLength <= 0 || trailerLength > st.size - FOOTER_BYTES) {
      throw new Error(`bad pack trailer length: ${packFile}`);
    }
    const dataLength = st.size - FOOTER_BYTES - trailerLength;
    const raw = Buffer.alloc(trailerLength);
    readSync(fd, raw, 0, trailerLength, dataLength);
    const parsed = JSON.parse(raw.toString("utf8")) as {
      v: unknown;
      kind: unknown;
      objects: unknown;
    };
    if (typeof parsed !== "object" || parsed === null || (parsed.v !== 1 && parsed.v !== 2)) {
      throw new Error(`bad pack trailer: ${packFile}`);
    }
    const mixed = parsed.v === 2;
    if (mixed ? parsed.kind !== "mixed" : parsed.kind !== "blob" && parsed.kind !== "tree") {
      throw new Error(`bad pack trailer: ${packFile}`);
    }
    const packKind = parsed.kind as PackKind;
    if (!Array.isArray(parsed.objects)) {
      throw new Error(`bad pack trailer: ${packFile}`);
    }
    const objects: TrailerObject[] = [];
    for (const item of parsed.objects) {
      if (!Array.isArray(item) || item.length !== (mixed ? 4 : 3)) {
        throw new Error(`bad pack trailer: ${packFile}`);
      }
      const kind: unknown = mixed ? item[3] : packKind;
      if (kind !== "blob" && kind !== "tree") {
        throw new Error(`bad pack trailer: ${packFile}`);
      }
      const candidate: unknown = { hash: item[0], offset: item[1], length: item[2], kind };
      if (!isTrailerObject(candidate, dataLength)) {
        throw new Error(`bad pack trailer: ${packFile}`);
      }
      objects.push(candidate);
    }
    return { kind: packKind, objects };
  } finally {
    closeSync(fd);
  }
}

function listPackFiles(packsDir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(packsDir).filter((f) => f.endsWith(".pack")).sort();
  } catch {
    return [];
  }
  return names.map((f) => join(packsDir, f));
}

function scanInto(packsDir: string, map: Map<string, IndexEntry>, bad: string[] | null): void {
  for (const packFile of listPackFiles(packsDir)) {
    try {
      const trailer = readPackTrailer(packFile);
      for (const o of trailer.objects) {
        if (!map.has(o.hash)) {
          map.set(o.hash, { packFile, offset: o.offset, length: o.length, kind: o.kind });
        }
      }
    } catch {
      if (bad !== null) bad.push(packFile);
    }
  }
}

function ensureIndex(stateDir: string | undefined): Map<string, IndexEntry> {
  const key = indexKey(stateDir);
  const cached = indexes.get(key);
  if (cached && builtDirs.has(key)) return cached;
  const map = new Map<string, IndexEntry>();
  indexes.set(key, map);
  const packsDir = existingStateSubdir(stateDir, "objects", "packs");
  if (packsDir !== null) scanInto(packsDir, map, null);
  builtDirs.add(key);
  indexGenerations.set(key, readStoreGeneration(stateDir));
  return map;
}

export function hasObject(stateDir: string | undefined, hash: string): boolean {
  if (!HASH_RE.test(hash)) return false;
  return ensureIndex(stateDir).has(hash);
}

export function readObject(stateDir: string | undefined, hash: string): { kind: ObjectKind; data: Buffer } {
  if (!HASH_RE.test(hash)) {
    throw new Error(`invalid object hash: ${hash}`);
  }
  let entry = ensureIndex(stateDir).get(hash);
  if (!entry) {
    builtDirs.delete(indexKey(stateDir));
    entry = ensureIndex(stateDir).get(hash);
  }
  if (!entry) {
    throw new Error(`object not found: ${hash}`);
  }
  if (!existsSync(entry.packFile)) {
    const fresh = new Map<string, IndexEntry>();
    const packsDir = existingStateSubdir(stateDir, "objects", "packs");
    if (packsDir !== null) scanInto(packsDir, fresh, null);
    const found = fresh.get(hash);
    if (!found || !existsSync(found.packFile)) throw new Error(`object pack missing for ${hash}`);
    indexes.set(indexKey(stateDir), fresh);
    indexGenerations.set(indexKey(stateDir), readStoreGeneration(stateDir));
    entry = found;
  }
  const fd = openSync(entry.packFile, constants.O_RDONLY);
  try {
    const data = Buffer.alloc(entry.length);
    let filled = 0;
    while (filled < entry.length) {
      const n = readSync(fd, data, filled, entry.length - filled, entry.offset + filled);
      if (n === 0) break;
      filled += n;
    }
    if (filled !== entry.length || sha256Hex(data) !== hash) {
      throw new Error(`object hash mismatch for ${hash}`);
    }
    return { kind: entry.kind, data };
  } finally {
    closeSync(fd);
  }
}

export function writePack(
  stateDir: string | undefined,
  kind: PackKind,
  objects: readonly PackObject[],
  opts?: { allowExisting?: boolean },
): string | null {
  if (kind !== "blob" && kind !== "tree" && kind !== "mixed") {
    throw new Error(`invalid pack kind: ${String(kind)}`);
  }
  for (const o of objects) {
    if (o.kind !== "blob" && o.kind !== "tree") {
      throw new Error(`invalid object kind: ${String(o.kind)} for ${o.hash}`);
    }
    if (kind !== "mixed" && o.kind !== kind) {
      throw new Error(`mixed pack kinds: expected ${kind}, got ${o.kind} for ${o.hash}`);
    }
    if (o.data.length > SNAPSHOT_MAX_BYTES) {
      throw new Error(`pack object ${o.hash} size ${o.data.length}B exceeds cap ${SNAPSHOT_MAX_BYTES}B`);
    }
    if (!HASH_RE.test(o.hash) || sha256Hex(o.data) !== o.hash) {
      throw new Error(`pack object hash mismatch for ${o.hash}`);
    }
  }
  const index = ensureIndex(stateDir);
  const fresh: PackObject[] = [];
  const seen = new Set<string>();
  for (const o of objects) {
    if (seen.has(o.hash)) continue;
    seen.add(o.hash);
    if (!opts?.allowExisting && index.has(o.hash)) continue;
    fresh.push(o);
  }
  if (fresh.length === 0) return null;
  const root = ensureSafeDir(resolve(stateDir ?? defaultStateDir()));
  const packsDir = ensureSafeDir(join(ensureSafeDir(join(root, "objects")), "packs"));
  const packId = randomBytes(16).toString("hex");
  let offset = 0;
  const trailerObjects: Array<[string, number, number, ObjectKind]> = [];
  for (const o of fresh) {
    trailerObjects.push([o.hash, offset, o.data.length, o.kind]);
    offset += o.data.length;
  }
  const listed = kind === "mixed" ? trailerObjects : trailerObjects.map(([h, off, len]) => [h, off, len]);
  const trailerBuf = Buffer.from(JSON.stringify({ v: kind === "mixed" ? 2 : 1, kind, objects: listed }), "utf8");
  const lengthBuf = Buffer.alloc(8);
  lengthBuf.writeBigUInt64BE(BigInt(trailerBuf.length));
  const payload = Buffer.concat([...fresh.map((o) => o.data), trailerBuf, lengthBuf, Buffer.from(MAGIC, "ascii")]);
  const target = join(packsDir, `${packId}.pack`);
  writeTmpThenRename(join(packsDir, `${packId}.pack.tmp`), target, payload, 0o600);
  for (const [hash, off, length, objKind] of trailerObjects) {
    if (opts?.allowExisting || !index.has(hash)) index.set(hash, { packFile: target, offset: off, length, kind: objKind });
  }
  return packId;
}

export function rebuildPackIndex(stateDir: string | undefined): void {
  const key = indexKey(stateDir);
  const map = new Map<string, IndexEntry>();
  indexes.set(key, map);
  const bad: string[] = [];
  const packsDir = existingStateSubdir(stateDir, "objects", "packs");
  if (packsDir !== null) scanInto(packsDir, map, bad);
  builtDirs.add(key);
  indexGenerations.set(key, readStoreGeneration(stateDir));
  if (bad.length > 0) {
    throw new Error(`bad pack files: ${bad.join(", ")}`);
  }
}

function readStoreGeneration(stateDir: string | undefined): number {
  try {
    const objectsDir = existingStateSubdir(stateDir, "objects");
    if (objectsDir === null) return 0;
    let raw: string;
    try {
      raw = readFileSync(join(objectsDir, "gc-generation"), "utf8");
    } catch {
      return 0;
    }
    const n = Number(raw.trim());
    if (!Number.isSafeInteger(n) || n < 0) return 0;
    return n;
  } catch {
    return 0;
  }
}

export function bumpStoreGeneration(stateDir: string | undefined): number {
  const root = ensureSafeDir(resolve(stateDir ?? defaultStateDir()));
  const objectsDir = ensureSafeDir(join(root, "objects"));
  const next = readStoreGeneration(stateDir) + 1;
  const tmp = join(objectsDir, `.tmp-generation-${randomBytes(6).toString("hex")}`);
  writeTmpThenRename(tmp, join(objectsDir, "gc-generation"), Buffer.from(String(next), "utf8"), 0o600);
  return next;
}

export function refreshPackIndexIfStale(stateDir: string | undefined): void {
  const key = indexKey(stateDir);
  if (!builtDirs.has(key)) return;
  if (indexGenerations.get(key) !== readStoreGeneration(stateDir)) {
    indexes.delete(key);
    builtDirs.delete(key);
    indexGenerations.delete(key);
  }
}

export function readPackSlice(packFile: string, offset: number, length: number): Buffer {
  const fd = openSync(packFile, constants.O_RDONLY);
  try {
    const data = Buffer.alloc(length);
    let filled = 0;
    while (filled < length) {
      const n = readSync(fd, data, filled, length - filled, offset + filled);
      if (n === 0) break;
      filled += n;
    }
    if (filled !== length) throw new Error(`short read in ${packFile}`);
    return data;
  } finally {
    closeSync(fd);
  }
}
