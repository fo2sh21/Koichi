/**
 * Dual-runtime SQLite boundary (M0.1b, m0.md §10).
 *
 * The kernel is written against `SqlDb`, the small structural subset of `bun:sqlite`'s `Database`
 * it actually uses. On Bun, `openDatabase` returns the native `Database` unchanged (zero overhead,
 * identical behavior). On Node 24 it returns a thin wrapper over `node:sqlite`'s `DatabaseSync`
 * that reproduces the Bun semantics the kernel relies on:
 *
 * - `query(sql)` returns a statement cached per SQL string (Bun caches `query()` statements too).
 * - `get()` with no row returns `null` (Node returns `undefined`).
 * - Rows are plain objects (Node returns null-prototype objects).
 * - Booleans bind as 1/0 and `undefined` binds as NULL (Node rejects both).
 * - `transaction(fn)` runs `fn` in BEGIN/COMMIT, or in a SAVEPOINT when already inside a
 *   transaction, and rolls back on throw (Bun's `db.transaction` semantics, deferred mode).
 *
 * No other module may import `bun:sqlite` or `node:sqlite` directly.
 */
import { createRequire } from "node:module";

export interface SqlRunResult {
  changes: number | bigint;
  lastInsertRowid: number | bigint;
}

export interface SqlStatement {
  // biome-ignore lint: rows are untyped at this boundary; call sites cast, exactly as with bun:sqlite.
  get(...params: any[]): any;
  all(...params: any[]): any[];
  run(...params: any[]): SqlRunResult;
}

export interface SqlDb {
  query(sql: string): SqlStatement;
  exec(sql: string): unknown;
  close(): void;
  transaction(fn: (...args: any[]) => any): (...args: any[]) => any;
}

export interface OpenDatabaseOptions {
  readonly?: boolean;
  create?: boolean;
}

export const SQLITE_RUNTIME: "bun" | "node" = typeof process.versions.bun === "string" ? "bun" : "node";

const requireHere = createRequire(import.meta.url);

export function openDatabase(path: string, opts: OpenDatabaseOptions = {}): SqlDb {
  if (SQLITE_RUNTIME === "bun") {
    const { Database } = requireHere("bun:sqlite") as {
      Database: new (p: string, o?: { readonly?: boolean; create?: boolean }) => SqlDb;
    };
    return new Database(path, opts.readonly ? { readonly: true } : { create: opts.create ?? true });
  }
  const { DatabaseSync } = requireHere("node:sqlite") as {
    DatabaseSync: new (p: string, o?: Record<string, unknown>) => NodeDatabaseSync;
  };
  // Bun's connection defaults: double-quoted string literals allowed, foreign keys off
  // (openLog turns them on explicitly).
  const nodeOpts: Record<string, unknown> = { enableDoubleQuotedStringLiterals: true, enableForeignKeyConstraints: false };
  if (opts.readonly) nodeOpts.readOnly = true;
  return new NodeSqlDb(sqliteCall(() => new DatabaseSync(path, nodeOpts)));
}

// ---- Node backend ----

interface NodeStatementSync {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): SqlRunResult;
  setReadBigInts(enabled: boolean): void;
}

interface NodeDatabaseSync {
  prepare(sql: string): NodeStatementSync;
  exec(sql: string): void;
  close(): void;
  readonly isOpen: boolean;
  readonly isTransaction: boolean;
}

// SQLite result-code names, as Bun reports them in `error.code` (extended name when known).
const PRIMARY_CODES = [
  "SQLITE_OK", "SQLITE_ERROR", "SQLITE_INTERNAL", "SQLITE_PERM", "SQLITE_ABORT", "SQLITE_BUSY", "SQLITE_LOCKED",
  "SQLITE_NOMEM", "SQLITE_READONLY", "SQLITE_INTERRUPT", "SQLITE_IOERR", "SQLITE_CORRUPT", "SQLITE_NOTFOUND",
  "SQLITE_FULL", "SQLITE_CANTOPEN", "SQLITE_PROTOCOL", "SQLITE_EMPTY", "SQLITE_SCHEMA", "SQLITE_TOOBIG",
  "SQLITE_CONSTRAINT", "SQLITE_MISMATCH", "SQLITE_MISUSE", "SQLITE_NOLFS", "SQLITE_AUTH", "SQLITE_FORMAT",
  "SQLITE_RANGE", "SQLITE_NOTADB", "SQLITE_NOTICE", "SQLITE_WARNING",
];
const EXTENDED_CODES: Record<number, string> = {
  261: "SQLITE_BUSY_RECOVERY", 517: "SQLITE_BUSY_SNAPSHOT", 773: "SQLITE_BUSY_TIMEOUT",
  262: "SQLITE_LOCKED_SHAREDCACHE", 264: "SQLITE_READONLY_RECOVERY", 520: "SQLITE_READONLY_CANTLOCK",
  776: "SQLITE_READONLY_ROLLBACK", 1032: "SQLITE_READONLY_DBMOVED", 266: "SQLITE_IOERR_READ",
  522: "SQLITE_IOERR_SHORT_READ", 778: "SQLITE_IOERR_WRITE", 1034: "SQLITE_IOERR_FSYNC", 3338: "SQLITE_IOERR_LOCK",
  267: "SQLITE_CORRUPT_VTAB", 270: "SQLITE_CANTOPEN_NOTEMPDIR", 526: "SQLITE_CANTOPEN_ISDIR",
  782: "SQLITE_CANTOPEN_FULLPATH", 275: "SQLITE_CONSTRAINT_CHECK", 531: "SQLITE_CONSTRAINT_COMMITHOOK",
  787: "SQLITE_CONSTRAINT_FOREIGNKEY", 1043: "SQLITE_CONSTRAINT_FUNCTION", 1299: "SQLITE_CONSTRAINT_NOTNULL",
  1555: "SQLITE_CONSTRAINT_PRIMARYKEY", 1811: "SQLITE_CONSTRAINT_TRIGGER", 2067: "SQLITE_CONSTRAINT_UNIQUE",
  2323: "SQLITE_CONSTRAINT_VTAB", 2579: "SQLITE_CONSTRAINT_ROWID", 516: "SQLITE_ABORT_ROLLBACK",
};

/** Give node:sqlite errors the `code` / `errno` shape bun:sqlite uses, so error classification matches. */
function sqliteCall<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    const err = e as { code?: string; errcode?: number; errno?: number };
    if (err && typeof err === "object" && err.code === "ERR_SQLITE_ERROR" && typeof err.errcode === "number") {
      err.code = EXTENDED_CODES[err.errcode] ?? PRIMARY_CODES[err.errcode & 0xff] ?? "SQLITE_ERROR";
      err.errno = err.errcode;
    }
    throw e;
  }
}

function bindable(params: unknown[]): unknown[] {
  return params.map((p) => (p === undefined ? null : p === true ? 1 : p === false ? 0 : p));
}

// Rows: plain objects; integers are read as BigInt and converted to Number, so values beyond
// 2^53 round silently as on Bun instead of throwing.
function plainRow(row: unknown): unknown {
  if (row === null || typeof row !== "object") return row;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = typeof v === "bigint" ? Number(v) : v;
  return out;
}

class NodeStatement implements SqlStatement {
  private readonly st: NodeStatementSync;
  constructor(st: NodeStatementSync) {
    this.st = st;
    st.setReadBigInts(true);
  }
  get(...params: unknown[]): unknown {
    const row = sqliteCall(() => this.st.get(...bindable(params)));
    return row === undefined ? null : plainRow(row);
  }
  all(...params: unknown[]): unknown[] {
    return sqliteCall(() => this.st.all(...bindable(params))).map(plainRow);
  }
  run(...params: unknown[]): SqlRunResult {
    const r = sqliteCall(() => this.st.run(...bindable(params)));
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }
}

class NodeSqlDb implements SqlDb {
  private readonly cache = new Map<string, NodeStatement>();
  private savepointSeq = 0;
  private readonly db: NodeDatabaseSync;

  constructor(db: NodeDatabaseSync) {
    this.db = db;
  }

  query(sql: string): SqlStatement {
    let st = this.cache.get(sql);
    if (!st) {
      st = new NodeStatement(sqliteCall(() => this.db.prepare(sql)));
      this.cache.set(sql, st);
    }
    return st;
  }

  exec(sql: string): void {
    sqliteCall(() => this.db.exec(sql));
  }

  close(): void {
    this.cache.clear();
    if (this.db.isOpen) this.db.close(); // idempotent, as on Bun
  }

  transaction(fn: (...args: any[]) => any): (...args: any[]) => any {
    return (...args: any[]) => {
      if (this.db.isTransaction) {
        const sp = `lma_sp_${++this.savepointSeq}`;
        this.exec(`SAVEPOINT ${sp}`);
        try {
          const out = fn(...args);
          this.exec(`RELEASE ${sp}`);
          return out;
        } catch (e) {
          // If SQLite already rolled the whole transaction back (e.g. OR ROLLBACK, FULL), the
          // savepoint is gone: keep the original error.
          if (this.db.isTransaction) {
            try {
              this.exec(`ROLLBACK TO ${sp}`);
              this.exec(`RELEASE ${sp}`);
            } catch {}
          }
          throw e;
        }
      }
      this.exec("BEGIN");
      try {
        const out = fn(...args);
        this.exec("COMMIT");
        return out;
      } catch (e) {
        if (this.db.isTransaction) this.exec("ROLLBACK");
        throw e;
      }
    };
  }
}
