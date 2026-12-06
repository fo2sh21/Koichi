import { existsSync, lstatSync, readdirSync, readFileSync, statSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../state-dir.ts";
import { bytesContainSecret } from "./credential-bytes.ts";
import { watchedSnapshot, workspaceWatchingEnabled } from "./watcher.ts";
import { hasObject, refreshPackIndexIfStale, writePack, SNAPSHOT_MAX_BYTES, type PackObject } from "./packs.ts";
import { encodeTree, type TreeEntry } from "./tree.ts";
import { snapshotScope, SKIP_DIRS } from "./scope.ts";
import { acquireStoreShared } from "./store-lease.ts";
import { openKeptStatCache, openStatCache, type CachedFile } from "./stat-cache.ts";
import { prefetchTree } from "./prefetch.ts";
import { lstatMany, type FileStat } from "./stat-batch.ts";
import type { IgnoreLayer } from "../../index/ignore.ts";

export interface SnapshotStats {
  files: number;
  dirsWalked: number;
  hashed: number;
  newBlobs: number;
  newTrees: number;
  secret: number;
  large: number;
  ignored: number;
  links: number;
  unreadable: number;
}

export interface SnapshotResult {
  treeRef: string;
  stats: SnapshotStats;
  skipped: { large: string[]; secret: string[] };
  unreadablePaths: string[];
  watchMismatch?: boolean;
}

export interface SnapshotOptions {
  rootReal: string;
  stateDir: string;
  harnessRoot?: string;
  dirty?: ReadonlySet<string>;
  noCache?: boolean;
  watched?: boolean;
  onPrefetched?: () => void;
}

const BLOB_FLUSH_BYTES = 64 * 1024 * 1024;
const SKIPPED_CAP = 200;

export function snapshotWorkspace(opts: SnapshotOptions): SnapshotResult {
  const lease = acquireStoreShared(opts.stateDir);
  try {
    refreshPackIndexIfStale(opts.stateDir);
    if (!opts.watched || opts.dirty !== undefined || opts.noCache) return snapshotWorkspaceInner(opts);
    return watchedSnapshot(opts, snapshotWorkspaceInner);
  } finally {
    lease.release();
  }
}

class StaleListing extends Error {}

function lstatOrNull(abs: string): FileStat | null {
  try {
    return lstatSync(abs);
  } catch {
    return null;
  }
}

function statFolders(paths: string[]): Map<string, FileStat | null> {
  const rows = lstatMany(paths) ?? paths.map(lstatOrNull);
  return new Map(paths.map((p, i) => [p, rows[i] ?? null] as const));
}

function sameStat(a: FileStat | null | undefined, b: FileStat | null | undefined): boolean {
  return a != null && b != null && a.mtimeMs === b.mtimeMs && a.size === b.size && a.ino === b.ino;
}

function snapshotWorkspaceInner(opts: SnapshotOptions): SnapshotResult {
  const { rootReal, stateDir, harnessRoot, dirty, noCache } = opts;
  const scope = snapshotScope(rootReal, stateDir, harnessRoot);
  const cache = workspaceWatchingEnabled()
    ? openKeptStatCache(stateDir, rootReal, scope.cacheVariant)
    : openStatCache(stateDir, rootReal, scope.cacheVariant);
  try {
    const startMs = Date.now();
    const prevLast = cache.lastStartMs();
    const ignoreEdited = [...(dirty ?? [])].some((p) => /(^|[\\/])(\.gitignore|\.git[\\/]info[\\/]exclude)$|^[\\/]*\.git$/i.test(p));
    const useWatched = dirty !== undefined && prevLast > 0 && !ignoreEdited;
    let dirtyFolders: Set<string> | undefined;
    const exactDirty = new Set<string>();
    if (useWatched) {
      dirtyFolders = new Set<string>([""]);
      for (const p of dirty!) {
        const norm = p.replace(/\\/g, "/");
        const trimmed = norm.replace(/^\/+/, "");
        if (trimmed === "" || trimmed === ".") continue;
        dirtyFolders.add(trimmed);
        exactDirty.add(trimmed);
        const parts = trimmed.split("/");
        for (let i = 0; i < parts.length; i++) {
          dirtyFolders.add(parts.slice(0, i).join("/"));
        }
      }
    }

    if (!useWatched && !noCache) cache.preloadAll();
    const pre = useWatched ? undefined : prefetchTree(rootReal, scope);
    opts.onPrefetched?.();
    const dirsNow = pre === undefined ? undefined : statFolders([...pre.dirents.keys()]);
    const lstatOf = (abs: string): FileStat => {
      const st = pre?.stats.get(abs);
      if (st?.isFile() === true) return st;
      const d = dirsNow?.get(abs);
      if (d === undefined) return lstatSync(abs);
      if (d === null) throw new Error(`lstat failed: ${abs}`);
      return d;
    };
    const stats: SnapshotStats = {
      files: 0,
      dirsWalked: 0,
      hashed: 0,
      newBlobs: 0,
      newTrees: 0,
      secret: 0,
      large: 0,
      ignored: 0,
      links: 0,
      unreadable: 0,
    };
    const skippedLarge: string[] = [];
    const skippedSecret: string[] = [];
    const visited = new Set<string>();
    const pending: Array<{ dirRel: string; files: Map<string, CachedFile>; tree: string }> = [];
    const blobQueue: PackObject[] = [];
    let queuedBytes = 0;
    const blobSeen = new Set<string>();
    const treeQueue = new Map<string, Buffer>();
    const treeSeen = new Set<string>();

    const flushBlobs = (): void => {
      if (blobQueue.length === 0) return;
      writePack(stateDir, "blob", blobQueue);
      blobQueue.length = 0;
      queuedBytes = 0;
    };

    let tainted = false;
    const unreadablePaths: string[] = [];
    const unreadable = (rel: string): void => {
      if (unreadablePaths.length < SKIPPED_CAP) unreadablePaths.push(rel);
      stats.unreadable++;
      tainted = true;
    };
    const walk = (
      dirAbs: string,
      dirRel: string,
      parentLayers: readonly IgnoreLayer[],
      deep = false,
      parentStale = false,
      dirStat?: FileStat,
    ): string | null => {
      if (pre === undefined) return walkOnce(dirAbs, dirRel, parentLayers, deep, true, true);
      const listStale = !sameStat(pre.stats.get(dirAbs), dirStat ?? dirsNow?.get(dirAbs) ?? lstatOrNull(dirAbs));
      const saved = { stats: { ...stats }, unreadable: unreadablePaths.length, large: skippedLarge.length, secret: skippedSecret.length, tainted };
      try {
        return walkOnce(dirAbs, dirRel, parentLayers, deep, listStale, parentStale || listStale);
      } catch (e) {
        if (!(e instanceof StaleListing)) throw e;
        Object.assign(stats, saved.stats);
        unreadablePaths.length = saved.unreadable;
        skippedLarge.length = saved.large;
        skippedSecret.length = saved.secret;
        tainted = saved.tainted;
        return walkOnce(dirAbs, dirRel, parentLayers, deep, true, true);
      }
    };
    const walkOnce = (
      dirAbs: string,
      dirRel: string,
      parentLayers: readonly IgnoreLayer[],
      deep: boolean,
      fresh: boolean,
      layersStale: boolean,
    ): string | null => {
      stats.dirsWalked++;
      visited.add(dirRel);
      const cachedFiles = cache.dirFiles(dirRel);
      const entries: TreeEntry[] = [];
      const fileMap = new Map<string, CachedFile>();
      let changed = false;
      let dirents: Dirent[];
      try {
        dirents = (fresh ? undefined : pre?.dirents.get(dirAbs)) ?? readdirSync(dirAbs, { withFileTypes: true });
      } catch (e) {
        if (dirRel === "") throw e;
        unreadable(dirRel);
        return null;
      }
      if (!layersStale && dirents.some((d) => d.name === ".gitignore")) {
        const gi = join(dirAbs, ".gitignore");
        layersStale = !sameStat(pre?.stats.get(gi), lstatOrNull(gi));
      }
      const prior = layersStale ? undefined : pre?.layers.get(dirRel);
      const layers = prior ?? scope.layersFor(dirRel, parentLayers, dirAbs);
      dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const ent of dirents) {
        const abs = join(dirAbs, ent.name);
        const rel = dirRel === "" ? ent.name : `${dirRel}/${ent.name}`;
        let isLink = false;
        try {
          if (ent.isSymbolicLink()) isLink = true;
        } catch {
          continue;
        }
        let lst: FileStat | undefined;
        if (!isLink) {
          try {
            lst = lstatOf(abs);
            if (lst.isSymbolicLink()) isLink = true;
          } catch {
            continue;
          }
          if (!fresh && !isLink && lst.isDirectory() !== ent.isDirectory()) throw new StaleListing();
        }
        if (isLink) {
          stats.links++;
          continue;
        }
        let isDir = false;
        try {
          isDir = ent.isDirectory();
        } catch {
          continue;
        }
        if (isDir) {
          if (SKIP_DIRS.has(ent.name.toLowerCase())) continue;
          if (scope.ignored(layers, rel, true)) {
            entries.push({ kind: "x", name: ent.name, hash: null, size: null });
            stats.ignored++;
            continue;
          }
          if (!noCache && useWatched && !deep && !dirtyFolders!.has(rel)) {
            const cachedTree = cache.dirTree(rel);
            if (cachedTree !== undefined && hasObject(stateDir, cachedTree)) {
              entries.push({ kind: "t", name: ent.name, hash: cachedTree, size: null });
              continue;
            }
          }
          const childHash = walk(abs, rel, layers, deep || exactDirty.has(rel), layersStale, lst);
          entries.push(childHash === null ? { kind: "x", name: ent.name, hash: null, size: null } : { kind: "t", name: ent.name, hash: childHash, size: null });
          continue;
        }
        let isFile = false;
        try {
          isFile = ent.isFile();
        } catch {
          continue;
        }
        if (!isFile) continue;
        if (scope.ignored(layers, rel, false)) {
          entries.push({ kind: "x", name: ent.name, hash: null, size: null });
          stats.ignored++;
          continue;
        }
        if (scope.isFloor(abs)) {
          entries.push({ kind: "x", name: ent.name, hash: null, size: null });
          continue;
        }
        let st;
        try {
          st = lst ?? statSync(abs);
        } catch {
          entries.push({ kind: "x", name: ent.name, hash: null, size: null });
          unreadable(rel);
          continue;
        }
        if (!st.isFile()) continue;
        if (st.nlink > 1) {
          entries.push({ kind: "x", name: ent.name, hash: null, size: null });
          continue;
        }
        if (st.size > SNAPSHOT_MAX_BYTES) {
          entries.push({ kind: "x", name: ent.name, hash: null, size: null });
          stats.large++;
          if (skippedLarge.length < SKIPPED_CAP) skippedLarge.push(rel);
          continue;
        }
        stats.files++;
        const inoStr = String(st.ino);
        const cached = cachedFiles.get(ent.name);
        let hash: string;
        let size = st.size;
        let secret = false;
        if (
          !noCache &&
          cached !== undefined &&
          cached.size === st.size &&
          cached.mtimeMs === st.mtimeMs &&
          cached.ctimeMs === st.ctimeMs &&
          cached.ino === inoStr &&
          st.mtimeMs < prevLast &&
          st.ctimeMs < prevLast &&
          (cached.secret || hasObject(stateDir, cached.hash))
        ) {
          hash = cached.hash;
          secret = cached.secret;
        } else {
          changed = true;
          let buf: Buffer;
          try {
            buf = readFileSync(abs);
          } catch {
            if (!fresh) throw new StaleListing();
            stats.files--;
            if (pre !== undefined && !existsSync(abs)) continue;
            entries.push({ kind: "x", name: ent.name, hash: null, size: null });
            unreadable(rel);
            continue;
          }
          if (buf.length > SNAPSHOT_MAX_BYTES) {
            stats.files--;
            entries.push({ kind: "x", name: ent.name, hash: null, size: null });
            stats.large++;
            if (skippedLarge.length < SKIPPED_CAP) skippedLarge.push(rel);
            continue;
          }
          size = buf.length;
          stats.hashed++;
          hash = sha256Hex(buf);
          secret = bytesContainSecret(buf);
          if (!secret && !blobSeen.has(hash) && !hasObject(stateDir, hash)) {
            blobSeen.add(hash);
            blobQueue.push({ hash, kind: "blob", data: buf });
            queuedBytes += buf.length;
            stats.newBlobs++;
            if (queuedBytes > BLOB_FLUSH_BYTES) flushBlobs();
          }
        }
        if (secret) {
          stats.secret++;
          if (skippedSecret.length < SKIPPED_CAP) skippedSecret.push(rel);
          entries.push({ kind: "s", name: ent.name, hash: null, size: null });
          fileMap.set(ent.name, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: inoStr, hash: "", secret: true });
        } else {
          entries.push({ kind: "f", name: ent.name, hash, size });
          fileMap.set(ent.name, { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: inoStr, hash, secret: false });
        }
      }
      const data = encodeTree(entries);
      const treeHash = sha256Hex(data);
      if (!treeSeen.has(treeHash) && !hasObject(stateDir, treeHash)) {
        treeSeen.add(treeHash);
        treeQueue.set(treeHash, data);
        stats.newTrees++;
      }
      if (changed || fileMap.size !== cachedFiles.size || cache.dirTree(dirRel) !== treeHash) pending.push({ dirRel, files: fileMap, tree: treeHash });
      return treeHash;
    };

    const treeRef = walk(rootReal, "", [])!;
    const last: PackObject[] = [...blobQueue];
    for (const [hash, data] of treeQueue) last.push({ hash, kind: "tree", data });
    if (last.length > 0) writePack(stateDir, "mixed", last);
    if (!tainted) {
      cache.commitDirs(pending);
      const dropped = !useWatched && cache.dropDirsNotIn(visited);
      if (pending.length > 0 || dropped) cache.finish(startMs);
    }
    return { treeRef, stats, skipped: { large: skippedLarge, secret: skippedSecret }, unreadablePaths };
  } finally {
    cache.close();
  }
}
