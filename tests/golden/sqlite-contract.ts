/**
 * The SqlDb contract the kernel relies on (src/core/sqlite.ts). Run on both backends:
 * tests/sqlite-adapter.test.ts (Bun) and tests-node/sqlite-adapter.node.test.ts (Node).
 */
import { openDatabase } from "../../src/core/sqlite.ts";

export interface ContractCheck {
  name: string;
  run(eq: (actual: unknown, expected: unknown) => void): void;
}

function fresh() {
  const db = openDatabase(":memory:");
  db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, a, b TEXT)");
  return db;
}

export const SQLITE_CONTRACT: ContractCheck[] = [
  {
    name: "get with no row returns null",
    run(eq) {
      const db = fresh();
      eq(db.query("SELECT a FROM t WHERE id = ?").get(1), null);
      db.close();
    },
  },
  {
    name: "rows are plain objects; all() returns an array of them",
    run(eq) {
      const db = fresh();
      db.query("INSERT INTO t (a, b) VALUES (?, ?)").run(1, "x");
      const row = db.query("SELECT a, b FROM t").get();
      eq(Object.getPrototypeOf(row) === Object.prototype, true);
      eq(row, { a: 1, b: "x" });
      eq(db.query("SELECT a FROM t").all(), [{ a: 1 }]);
      db.close();
    },
  },
  {
    name: "run returns changes and lastInsertRowid as numbers",
    run(eq) {
      const db = fresh();
      const r = db.query("INSERT INTO t (a) VALUES (?)").run(7);
      eq([Number(r.changes), Number(r.lastInsertRowid)], [1, 1]);
      db.close();
    },
  },
  {
    name: "booleans bind as 1/0 and undefined as NULL; null binds as NULL",
    run(eq) {
      const db = fresh();
      const ins = db.query("INSERT INTO t (a, b) VALUES (?, ?)");
      ins.run(true, null);
      ins.run(false, undefined);
      eq(db.query("SELECT a, b FROM t ORDER BY id").all(), [
        { a: 1, b: null },
        { a: 0, b: null },
      ]);
      db.close();
    },
  },
  {
    name: "transaction commits, and rolls back on throw",
    run(eq) {
      const db = fresh();
      db.transaction(() => db.query("INSERT INTO t (a) VALUES (1)").run())();
      let threw = false;
      try {
        db.transaction(() => {
          db.query("INSERT INTO t (a) VALUES (2)").run();
          throw new Error("boom");
        })();
      } catch {
        threw = true;
      }
      eq(threw, true);
      eq(db.query("SELECT a FROM t").all(), [{ a: 1 }]);
      db.close();
    },
  },
  {
    name: "transaction inside an explicit BEGIN IMMEDIATE nests and rolls back only its part",
    run(eq) {
      const db = fresh();
      db.exec("BEGIN IMMEDIATE");
      db.query("INSERT INTO t (a) VALUES (1)").run();
      try {
        db.transaction(() => {
          db.query("INSERT INTO t (a) VALUES (2)").run();
          throw new Error("inner");
        })();
      } catch {}
      db.transaction(() => db.query("INSERT INTO t (a) VALUES (3)").run())();
      db.exec("COMMIT");
      eq(db.query("SELECT a FROM t ORDER BY id").all(), [{ a: 1 }, { a: 3 }]);
      db.close();
    },
  },
  {
    name: "errors carry Bun-style code and errno (extended and primary)",
    run(eq) {
      const db = fresh();
      db.exec("CREATE UNIQUE INDEX ua ON t(a)");
      db.query("INSERT INTO t (a) VALUES (1)").run();
      const err = (f: () => unknown) => {
        try {
          f();
          return null;
        } catch (e) {
          const x = e as { code?: string; errno?: number; message?: string };
          return { code: x.code, errno: x.errno };
        }
      };
      eq(err(() => db.query("INSERT INTO t (a) VALUES (1)").run()), { code: "SQLITE_CONSTRAINT_UNIQUE", errno: 2067 });
      eq(err(() => db.query("SELEC 1").get()), { code: "SQLITE_ERROR", errno: 1 });
      eq(err(() => openDatabase("missing-dir-lma/x.db", { readonly: true })), { code: "SQLITE_CANTOPEN", errno: 14 });
      db.close();
    },
  },
  {
    name: "integers beyond 2^53 read as rounded numbers (no throw)",
    run(eq) {
      const db = openDatabase(":memory:");
      db.exec("CREATE TABLE n (v INTEGER)");
      db.query("INSERT INTO n (v) VALUES (?)").run(1e18);
      eq(db.query("SELECT v FROM n").get(), { v: 1e18 });
      db.close();
    },
  },
  {
    name: "nested transaction rethrows the original error when SQLite already rolled back",
    run(eq) {
      const db = fresh();
      db.exec("CREATE UNIQUE INDEX ua ON t(a)");
      db.query("INSERT INTO t (a) VALUES (1)").run();
      db.exec("BEGIN");
      let message = "";
      try {
        db.transaction(() => db.query("INSERT OR ROLLBACK INTO t (a) VALUES (1)").run())();
      } catch (e) {
        message = String((e as Error).message);
      }
      try {
        db.exec("ROLLBACK");
      } catch {}
      eq(message.includes("UNIQUE constraint failed"), true);
      db.close();
    },
  },
  {
    name: "double-quoted string literals and repeated close behave as on Bun",
    run(eq) {
      const db = openDatabase(":memory:");
      eq(db.query('SELECT "lit" AS v').get(), { v: "lit" });
      db.close();
      let threw = false;
      try {
        db.close();
      } catch {
        threw = true;
      }
      eq(threw, false);
    },
  },
  {
    name: "FTS5 is available",
    run(eq) {
      const db = openDatabase(":memory:");
      db.exec("CREATE VIRTUAL TABLE f USING fts5(body)");
      db.query("INSERT INTO f (body) VALUES (?)").run("hello harness");
      eq(db.query("SELECT body FROM f WHERE f MATCH ?").all("harness"), [{ body: "hello harness" }]);
      db.close();
    },
  },
];
