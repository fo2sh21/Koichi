import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { openDatabase, type SqlDb } from "../core/sqlite.ts";
import { sha256Hex } from "../core/state-dir.ts";

export const SCHEMA_VERSION = 1;
export const QUERIES_VERSION = 1;

const DDL = `
CREATE TABLE index_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE names(id INTEGER PRIMARY KEY, text TEXT NOT NULL UNIQUE);
CREATE TABLE files(
  id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, lang TEXT NOT NULL, size INTEGER NOT NULL,
  mtime_ms REAL NOT NULL, hash TEXT NOT NULL, parse_errors INTEGER NOT NULL DEFAULT 0,
  stale INTEGER NOT NULL DEFAULT 0, gen INTEGER NOT NULL);
CREATE TABLE nodes(
  id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL, name_id INTEGER NOT NULL, kind TEXT NOT NULL,
  handle TEXT NOT NULL, parent_id INTEGER, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL,
  local INTEGER NOT NULL, start_off INTEGER NOT NULL, end_off INTEGER NOT NULL);
CREATE INDEX nodes_file ON nodes(file_id);
CREATE INDEX nodes_name ON nodes(name_id);
CREATE TABLE refs(
  name_id INTEGER NOT NULL, file_id INTEGER NOT NULL, kind TEXT NOT NULL, lines BLOB NOT NULL,
  PRIMARY KEY(name_id, file_id, kind)) WITHOUT ROWID;
CREATE INDEX refs_file ON refs(file_id);
CREATE TABLE file_imports(file_id INTEGER NOT NULL, stem TEXT NOT NULL, PRIMARY KEY(file_id, stem)) WITHOUT ROWID;
CREATE VIRTUAL TABLE nodes_fts USING fts5(name, split, path, content='', contentless_delete=1, tokenize='unicode61');
`;

export function canonicalRoot(root: string): string {
  try {
    return realpathSync(resolve(root));
  } catch {
    return resolve(root);
  }
}

export function indexPath(stateDir: string, root: string): string {
  return join(stateDir, "index", `${sha256Hex(canonicalRoot(root)).slice(0, 16)}.db`);
}

function readMeta(db: SqlDb): Record<string, string> {
  try {
    const rows = db.query("SELECT key, value FROM index_meta").all() as { key: string; value: string }[];
    return Object.fromEntries(rows.map((r) => [r.key, r.value]));
  } catch {
    return {};
  }
}

function quote(s: string): string {
  return `'${s.replaceAll("'", "''")}'`;
}

function pragmas(db: SqlDb): void {
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA wal_autocheckpoint=0; PRAGMA foreign_keys=OFF;");
}

export function removeIndexFiles(path: string): void {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
}

export function openIndex(stateDir: string, root: string): { db: SqlDb; path: string; rebuilt: boolean } {
  const path = indexPath(stateDir, root);
  mkdirSync(join(stateDir, "index"), { recursive: true, mode: 0o700 });
  const want = { schemaVersion: String(SCHEMA_VERSION), queriesVersion: String(QUERIES_VERSION), root: canonicalRoot(root) };
  let db: SqlDb | undefined;
  try {
    db = openDatabase(path, { create: true });
    const meta = readMeta(db);
    if (meta.schemaVersion === want.schemaVersion && meta.queriesVersion === want.queriesVersion && meta.root === want.root) {
      pragmas(db);
      return { db, path, rebuilt: false };
    }
    db.close();
  } catch {
    db?.close();
  }
  removeIndexFiles(path);
  const fresh = openDatabase(path, { create: true });
  pragmas(fresh);
  const rows = Object.entries({ ...want, generation: "0" }).map(([k, v]) => `(${quote(k)}, ${quote(v)})`).join(", ");
  fresh.exec(`BEGIN; ${DDL} INSERT INTO index_meta(key, value) VALUES ${rows}; COMMIT;`);
  return { db: fresh, path, rebuilt: true };
}
