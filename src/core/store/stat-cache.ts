import { join, resolve } from "node:path";
import { ensureSafeDir, sha256Hex } from "../state-dir.ts";
import { openDatabase, type SqlDb } from "../sqlite.ts";

export interface CachedFile {
  size: number;
  mtimeMs: number;
  ctimeMs?: number;
  ino: string;
  hash: string;
  secret: boolean;
}

interface FileRow {
  name: string;
  size: number;
  mtime_ms: number;
  ctime_ms: number | null;
  ino: string;
  hash: string;
  secret: number;
}

export interface StatCache {
  lastStartMs(): number;
  preloadAll(): void;
  dirFiles(dirRel: string): Map<string, CachedFile>;
  dirTree(dirRel: string): string | undefined;
  commitDir(dirRel: string, files: ReadonlyMap<string, CachedFile>, tree: string): void;
  commitDirs(items: ReadonlyArray<{ dirRel: string; files: ReadonlyMap<string, CachedFile>; tree: string }>): void;
  dropDirsNotIn(visited: ReadonlySet<string>): boolean;
  finish(startMs: number): void;
  close(): void;
}

interface OwnedStatCache extends StatCache {
  forget(): void;
}

const kept = new Map<string, OwnedStatCache>();

export function openKeptStatCache(stateDir: string, rootReal: string, variant = ""): StatCache {
  const path = statCachePath(stateDir, rootReal, variant);
  let c = kept.get(path);
  if (c === undefined) {
    c = openOwnedStatCache(stateDir, rootReal, variant);
    kept.set(path, c);
  }
  const owned = c;
  return { ...owned, close: () => owned.forget() };
}

export function closeKeptStatCaches(): void {
  for (const c of kept.values()) {
    try {
      c.close();
    } catch {}
  }
  kept.clear();
}

export function statCachePath(stateDir: string, rootReal: string, variant = ""): string {
  const key = variant === "" ? rootReal : `${rootReal}\u0000${variant}`;
  const norm = process.platform === "win32" ? key.toLowerCase() : key;
  const id = sha256Hex(norm).slice(0, 16);
  return join(resolve(stateDir), "statcache", `${id}.db`);
}

export function openStatCache(stateDir: string, rootReal: string, variant = ""): StatCache {
  return openOwnedStatCache(stateDir, rootReal, variant);
}

function openOwnedStatCache(stateDir: string, rootReal: string, variant: string): OwnedStatCache {
  ensureSafeDir(join(resolve(stateDir), "statcache"));
  const db: SqlDb = openDatabase(statCachePath(stateDir, rootReal, variant));
  db.exec("PRAGMA busy_timeout = 5000");
  for (const deadline = Date.now() + 5000; ; ) {
    try {
      db.exec("PRAGMA journal_mode=WAL");
      break;
    } catch (e) {
      if (Date.now() >= deadline || !/SQLITE_BUSY|database is locked/i.test(String((e as Error).message))) {
        db.close();
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  db.exec("PRAGMA synchronous=NORMAL");
  db.exec(
    "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)",
  );
  const cols = db.query("PRAGMA table_info(files)").all() as { name: string }[];
  if (cols.length > 0 && !cols.some((c) => c.name === "ctime_ms")) {
    db.exec("DROP TABLE files; DROP TABLE IF EXISTS dirs; DELETE FROM meta");
  }
  db.exec(
    "CREATE TABLE IF NOT EXISTS files (dir TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, mtime_ms REAL NOT NULL, ctime_ms REAL, ino TEXT NOT NULL, hash TEXT NOT NULL, secret INTEGER NOT NULL, PRIMARY KEY (dir, name))",
  );
  db.exec("CREATE TABLE IF NOT EXISTS dirs (rel TEXT PRIMARY KEY, tree TEXT NOT NULL)");

  const getMeta = db.query("SELECT v FROM meta WHERE k = 'lastStartMs'");
  const getFiles = db.query(
    "SELECT name, size, mtime_ms, ctime_ms, ino, hash, secret FROM files WHERE dir = ?",
  );
  const getTree = db.query("SELECT tree FROM dirs WHERE rel = ?");
  const delFiles = db.query("DELETE FROM files WHERE dir = ?");
  const insFile = db.query(
    "INSERT INTO files (dir, name, size, mtime_ms, ctime_ms, ino, hash, secret) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const putTree = db.query("INSERT OR REPLACE INTO dirs (rel, tree) VALUES (?, ?)");
  const putMeta = db.query("INSERT OR REPLACE INTO meta (k, v) VALUES ('lastStartMs', ?)");
  const listDirs = db.query("SELECT rel FROM dirs");
  const allFiles = db.query("SELECT dir, name, size, mtime_ms, ctime_ms, ino, hash, secret FROM files");
  const allTrees = db.query("SELECT rel, tree FROM dirs");
  let filesByDir: Map<string, Map<string, CachedFile>> | undefined;
  let treesByDir: Map<string, string> | undefined;
  const toCached = (r: FileRow): CachedFile => ({
    size: r.size,
    mtimeMs: r.mtime_ms,
    ctimeMs: r.ctime_ms ?? undefined,
    ino: String(r.ino),
    hash: r.hash,
    secret: r.secret === 1,
  });
  const listFileDirs = db.query("SELECT DISTINCT dir FROM files");
  const delDir = db.query("DELETE FROM dirs WHERE rel = ?");

  const commitTx = db.transaction(
    (dirRel: string, entries: Array<[string, CachedFile]>, tree: string) => {
      delFiles.run(dirRel);
      for (const [name, f] of entries) {
        insFile.run(dirRel, name, f.size, f.mtimeMs, f.ctimeMs ?? null, f.ino, f.hash, f.secret ? 1 : 0);
      }
      putTree.run(dirRel, tree);
    },
  );

  const commitAllTx = db.transaction((items: ReadonlyArray<{ dirRel: string; files: ReadonlyMap<string, CachedFile>; tree: string }>) => {
    for (const it of items) commitTx(it.dirRel, [...it.files.entries()], it.tree);
  });

  const dropTx = db.transaction((rels: string[]) => {
    for (const r of rels) {
      delDir.run(r);
      delFiles.run(r);
    }
  });

  return {
    lastStartMs(): number {
      const row = getMeta.get() as { v: string } | null;
      if (!row) return 0;
      const n = Number(row.v);
      return Number.isFinite(n) ? n : 0;
    },
    preloadAll(): void {
      filesByDir = new Map();
      for (const r of allFiles.all() as Array<FileRow & { dir: string }>) {
        let m = filesByDir.get(r.dir);
        if (m === undefined) filesByDir.set(r.dir, (m = new Map()));
        m.set(r.name, toCached(r));
      }
      treesByDir = new Map();
      for (const r of allTrees.all() as Array<{ rel: string; tree: string }>) treesByDir.set(r.rel, r.tree);
    },
    dirFiles(dirRel: string): Map<string, CachedFile> {
      if (filesByDir !== undefined) return filesByDir.get(dirRel) ?? new Map();
      const out = new Map<string, CachedFile>();
      const rows = getFiles.all(dirRel) as Array<{
        name: string;
        size: number;
        mtime_ms: number;
        ctime_ms: number | null;
        ino: string;
        hash: string;
        secret: number;
      }>;
      for (const r of rows) {
        out.set(r.name, {
          size: r.size,
          mtimeMs: r.mtime_ms,
          ctimeMs: r.ctime_ms ?? undefined,
          ino: String(r.ino),
          hash: r.hash,
          secret: r.secret === 1,
        });
      }
      return out;
    },
    dirTree(dirRel: string): string | undefined {
      if (treesByDir !== undefined) return treesByDir.get(dirRel);
      const row = getTree.get(dirRel) as { tree: string } | null;
      return row ? row.tree : undefined;
    },
    commitDir(dirRel: string, files: ReadonlyMap<string, CachedFile>, tree: string): void {
      commitTx(dirRel, [...files.entries()], tree);
    },
    commitDirs(items: ReadonlyArray<{ dirRel: string; files: ReadonlyMap<string, CachedFile>; tree: string }>): void {
      if (items.length > 0) commitAllTx(items);
    },
    dropDirsNotIn(visited: ReadonlySet<string>): boolean {
      const dirRows = treesByDir !== undefined ? [...treesByDir.keys()].map((rel) => ({ rel })) : (listDirs.all() as Array<{ rel: string }>);
      const fileDirRows = filesByDir !== undefined ? [...filesByDir.keys()].map((dir) => ({ dir })) : (listFileDirs.all() as Array<{ dir: string }>);
      const missing = new Set<string>();
      for (const r of dirRows) {
        if (!visited.has(r.rel)) missing.add(r.rel);
      }
      for (const r of fileDirRows) {
        if (!visited.has(r.dir)) missing.add(r.dir);
      }
      if (missing.size === 0) return false;
      dropTx([...missing]);
      return true;
    },
    finish(startMs: number): void {
      putMeta.run(String(startMs));
    },
    forget(): void {
      filesByDir = undefined;
      treesByDir = undefined;
    },
    close(): void {
      db.close();
    },
  };
}
