import { describe, test, expect } from "bun:test";
import { Database } from "bun:sqlite";

describe("fts5 baseline", () => {
  test("MATCH query returns BM25-ranked hits", () => {
    const db = new Database(":memory:");
    db.exec("CREATE VIRTUAL TABLE t USING fts5(x);");
    db.exec("INSERT INTO t VALUES ('the quick brown fox'), ('lazy dog sleeps'), ('brown dog barks');");
    const rows = db.query("SELECT x, rank FROM t WHERE t MATCH 'brown' ORDER BY rank;").all() as {
      x: string;
      rank: number;
    }[];
    expect(rows.length).toBe(2);
    expect(rows[0].rank).toBeLessThanOrEqual(rows[1].rank);
  });
});
