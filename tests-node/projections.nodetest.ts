import { test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openLog } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), "..", "tests", "fixtures", "pre-m0");

test("pre-M0 (v1) fixture DBs migrate to v2 with consistent projections (Node)", () => {
  for (const name of readdirSync(fixtureDir)) {
    const copy = mkdtempSync(join(tmpdir(), "lma-proj-node-"));
    try {
      cpSync(join(fixtureDir, name), copy, { recursive: true });
      const db = openLog(join(copy, "runs.db"));
      try {
        const versions = (db.query("SELECT version FROM schema_version ORDER BY version").all() as { version: number }[]).map(
          (r) => r.version,
        );
        assert.deepEqual(versions, [1, 2, 3, 4, 5, 6]);
        for (const r of db.query("SELECT id FROM runs").all() as { id: string }[]) {
          assert.deepEqual(verifyProjections(db, r.id), { ok: true, diffs: [] });
        }
      } finally {
        db.close();
      }
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  }
});
