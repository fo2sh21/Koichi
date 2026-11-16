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
    DatabaseSync: new (p: string, o?: { readOnly?: boolean }) => NodeDatabaseSync;
  };
  return new NodeSqlDb(new DatabaseSync(path, opts.readonly ? { readOnly: true } : {}));
}

// ---- Node backend ----

interface NodeStatementSync {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): SqlRunResult;
}

interface NodeDatabaseSync {
  prepare(sql: string): NodeStatementSync;
  exec(sql: string): void;
  close(): void;
  readonly isTransaction: boolean;
}

function bindable(params: unknown[]): unknown[] {
  return params.map((p) => (p === undefined ? null : p === true ? 1 : p === false ? 0 : p));
}

function plainRow(row: unknown): unknown {
  return row !== null && typeof row === "object" ? Object.assign({}, row) : row;
}

class NodeStatement implements SqlStatement {
  private readonly st: NodeStatementSync;
  constructor(st: NodeStatementSync) {
    this.st = st;
  }
  get(...params: unknown[]): unknown {
    const row = this.st.get(...bindable(params));
    return row === undefined ? null : plainRow(row);
  }
  all(...params: unknown[]): unknown[] {
    return this.st.all(...bindable(params)).map(plainRow);
  }
  run(...params: unknown[]): SqlRunResult {
    const r = this.st.run(...bindable(params));
    return { changes: r.changes, lastInsertRowid: r.lastInsertRowid };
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
      st = new NodeStatement(this.db.prepare(sql));
      this.cache.set(sql, st);
    }
    return st;
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  close(): void {
    this.cache.clear();
    this.db.close();
  }

  transaction(fn: (...args: any[]) => any): (...args: any[]) => any {
    return (...args: any[]) => {
      if (this.db.isTransaction) {
        const sp = `lma_sp_${++this.savepointSeq}`;
        this.db.exec(`SAVEPOINT ${sp}`);
        try {
          const out = fn(...args);
          this.db.exec(`RELEASE ${sp}`);
          return out;
        } catch (e) {
          this.db.exec(`ROLLBACK TO ${sp}`);
          this.db.exec(`RELEASE ${sp}`);
          throw e;
        }
      }
      this.db.exec("BEGIN");
      try {
        const out = fn(...args);
        this.db.exec("COMMIT");
        return out;
      } catch (e) {
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
        throw e;
      }
    };
  }
}
