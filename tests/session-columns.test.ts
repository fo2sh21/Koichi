import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

test("a v5 log whose proj_sessions lacks the unread columns gains them on open without a version bump", () => {
  const dir = mkdtempSync(join(tmpdir(), "lma-session-cols-"));
  dirs.push(dir);
  const path = join(dir, "log.db");
  const first = openLog(path);
  first.exec("ALTER TABLE proj_sessions DROP COLUMN last_read");
  first.exec("ALTER TABLE proj_sessions DROP COLUMN last_turn_end");
  first.close();
  const db = openLog(path);
  const cols = (db.query("PRAGMA table_info(proj_sessions)").all() as { name: string }[]).map((c) => c.name);
  expect(cols).toContain("last_read");
  expect(cols).toContain("last_turn_end");
  const versions = (db.query("SELECT version FROM schema_version ORDER BY version").all() as { version: number }[]).map((r) => r.version);
  expect(versions).toEqual([1, 2, 3, 4, 5]);
  db.close();
});
