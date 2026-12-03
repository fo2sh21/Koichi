import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openLog } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { openDatabase } from "../src/core/sqlite.ts";

const here = dirname(fileURLToPath(import.meta.url));

function makeV3Db(path: string): void {
  const db = openDatabase(path, { create: true });
  db.exec(readFileSync(join(here, "..", "tests", "fixtures", "schema-v3.sql"), "utf8"));
  db.exec("INSERT INTO schema_version (version) VALUES (1); INSERT INTO schema_version (version) VALUES (2); INSERT INTO schema_version (version) VALUES (3);");
  db.exec("INSERT INTO runs (id, status) VALUES ('r', 'paused')");
  db.exec("INSERT INTO budgets (run_id, max_steps, max_tokens, steps_used, tokens_used) VALUES ('r', 7, 900, 5, 120)");
  db.exec(
    `INSERT INTO events (run_id, seq, actor, kind, payload) VALUES ('r', 0, 'kernel', 'budget.reset', '{"baseSteps":5,"windowMaxSteps":4}')`,
  );
  db.close();
}

test("a v3 database migrates to v4 with proj_grants and keeps its rows (Node)", () => {
  const dir = mkdtempSync(join(tmpdir(), "lma-grants-node-"));
  try {
    const path = join(dir, "runs.db");
    makeV3Db(path);
    const db = openLog(path);
    try {
      const versions = (db.query("SELECT version FROM schema_version ORDER BY version").all() as { version: number }[]).map(
        (r) => r.version,
      );
      assert.deepEqual(versions, [1, 2, 3, 4, 5, 6]);
      assert.notEqual(
        db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'proj_grants'").get(),
        null,
      );
      const migrated = db.query("PRAGMA table_info(proj_grants)").all();
      const fresh = openLog(":memory:");
      try {
        assert.deepEqual(fresh.query("PRAGMA table_info(proj_grants)").all(), migrated);
      } finally {
        fresh.close();
      }
      assert.equal((db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n, 1);
      assert.deepEqual(verifyProjections(db, "r"), { ok: true, diffs: [] });
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
