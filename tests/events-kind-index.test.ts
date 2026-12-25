import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLog } from "../src/core/event-log.ts";
import { openDatabase } from "../src/core/sqlite.ts";

test("lookups by run and kind use the index, and an older database gets it on open", () => {
  const dir = mkdtempSync(join(tmpdir(), "kind-index-"));
  const path = join(dir, "runs.db");
  try {
    openLog(path).close();
    const old = openDatabase(path);
    old.exec("DROP INDEX idx_events_run_kind_seq; CREATE INDEX idx_events_run_seq ON events(run_id, seq);");
    old.close();
    const db = openLog(path);
    const names = (db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'events'").all() as { name: string }[]).map((r) => r.name);
    const plan = (db.query("EXPLAIN QUERY PLAN SELECT payload FROM events WHERE run_id = ? AND kind = 'grant.denied' ORDER BY seq DESC").all("r") as { detail: string }[])[0]!.detail;
    db.close();
    expect(names).toContain("idx_events_run_kind_seq");
    expect(names).not.toContain("idx_events_run_seq");
    expect(plan).toContain("idx_events_run_kind_seq");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
