import { afterAll, expect, test } from "bun:test";
import { openLog } from "../src/core/event-log.ts";
import { runStoreGc } from "../src/core/store/gc.ts";
import { cleanup, scratch, seedSession, write } from "./torture/fixtures.ts";

afterAll(cleanup);

test("#183: a dry-run GC expires nothing, and a real GC still does", () => {
  const s = scratch("rt2-183");
  const { target } = seedSession(
    s,
    (root) => {
      write(root, "a.txt", "v1");
    },
    (root) => {
      write(root, "b.txt", "v2");
    },
  );
  const db = openLog(s.dbPath);
  try {
    const old = new Date(Date.now() - 40 * 86400 * 1000).toISOString();
    db.query("UPDATE checkpoints SET created_at = ? WHERE id = ?").run(old, target);
    const row = db.query("SELECT expired_at FROM checkpoints WHERE id = ?").get(target) as {
      expired_at: string | null;
    };
    expect(row.expired_at).toBeNull();
    const report = runStoreGc(db, s.stateDir, { dryRun: true, graceMs: 0 });
    expect(report.packsDeleted).toBe(0);
    const after = db.query("SELECT expired_at FROM checkpoints WHERE id = ?").get(target) as {
      expired_at: string | null;
    };
    expect(after.expired_at).toBeNull();
    runStoreGc(db, s.stateDir, { graceMs: 0 });
    expect((db.query("SELECT expired_at FROM checkpoints WHERE id = ?").get(target) as { expired_at: string | null }).expired_at).not.toBeNull();
  } finally {
    db.close();
  }
});
