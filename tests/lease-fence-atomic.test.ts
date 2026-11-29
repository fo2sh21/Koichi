import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, readRun, setRunStatus, startRun } from "../src/core/event-log.ts";
import { acquireWorkspaceLease, releaseWorkspaceLease, verifyWritePathFence } from "../src/core/lease.ts";

const scratchDirs: string[] = [];
afterAll(() => {
  for (const d of scratchDirs) rmSync(d, { recursive: true, force: true });
});

function scratch(name: string): { base: string; root: string; stateDir: string } {
  const base = realpathSync(mkdtempSync(join(realpathSync(tmpdir()), `lma-fence-${process.pid}-${name}-`)));
  scratchDirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  return { base, root, stateDir };
}

const LATER_LEASE_SQL =
  "SELECT id, run_id, payload FROM events WHERE id > ? AND kind = 'lease.taken' ORDER BY id ASC";

describe("#5 later-lease fence query is served by the kind/id index", () => {
  test("EXPLAIN QUERY PLAN uses idx_events_kind_id", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const plan = db.query(`EXPLAIN QUERY PLAN ${LATER_LEASE_SQL}`).all(0) as { detail: string }[];
      expect(plan.some((row) => row.detail.includes("idx_events_kind_id"))).toBe(true);
    } finally {
      db.close();
    }
  });

  test("openLog recreates the index on a database that lost it", () => {
    const { base } = scratch("selfheal");
    const path = join(base, "harness.db");
    const first = openLog(path);
    first.close();
    const dropped = openLog(path);
    dropped.exec("DROP INDEX idx_events_kind_id");
    dropped.close();
    const reopened = openLog(path);
    try {
      const row = reopened
        .query("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_events_kind_id'")
        .get() as { name: string } | null;
      expect(row).not.toBeNull();
      const plan = reopened.query(`EXPLAIN QUERY PLAN ${LATER_LEASE_SQL}`).all(0) as { detail: string }[];
      expect(plan.some((r) => r.detail.includes("idx_events_kind_id"))).toBe(true);
    } finally {
      reopened.close();
      for (const sfx of ["", "-wal", "-shm"]) rmSync(path + sfx, { force: true });
    }
  });
});

describe("#5 fence loss commits its events in one transaction", () => {
  function supersededSetup(): {
    db: ReturnType<typeof openLog>;
    base: string;
    propId: number;
    appId: number;
    leaseA: ReturnType<typeof acquireWorkspaceLease>;
    leaseB: ReturnType<typeof acquireWorkspaceLease>;
    runId: string;
  } {
    const { base, root, stateDir } = scratch("loss");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "tracked.txt"), "original");
    const db = openLog(":memory:");
    const runId = "run-a";
    startRun(db, runId);
    setRunStatus(db, runId, "approved", "kernel");
    setRunStatus(db, runId, "running", "kernel");
    startRun(db, "run-b");
    setRunStatus(db, "run-b", "approved", "kernel");
    setRunStatus(db, "run-b", "running", "kernel");
    const leaseA = acquireWorkspaceLease(db, runId, [root], { stateDir });
    const leaseB = acquireWorkspaceLease(db, "run-b", [root], { stateDir, forceStaleTakeover: true });
    const propA = appendEvent(db, runId, "tool.proposed", { tool: "write_file" }, { actor: "model" });
    const appA = appendEvent(
      db,
      runId,
      "tool.approved",
      { proposalId: propA.id, tool: "write_file", tier: "write", effectClass: "file_write" },
      { parentId: propA.id, actor: "kernel" },
    );
    return { db, base, propId: propA.id, appId: appA.id, leaseA, leaseB, runId };
  }

  test("unconfirmed_effect, lease.lost and run.failed land together, in order", () => {
    const { db, runId, propId, appId, leaseA, leaseB } = supersededSetup();
    try {
      const res = verifyWritePathFence(db, runId, leaseA, appId, propId);
      expect(res.ok).toBe(false);
      const kinds = readRun(db, runId).map((e) => e.kind);
      expect(kinds.slice(-4)).toEqual(["unconfirmed_effect", "lease.lost", "run.failed", "run.status"]);
      const row = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string };
      expect(row.status).toBe("failed");
      releaseWorkspaceLease(db, "run-b", leaseB);
    } finally {
      db.close();
    }
  });

  test("a failed fence-loss batch rolls back and still fails the run", () => {
    const { db, runId, propId, leaseA, leaseB } = supersededSetup();
    try {
      const before = readRun(db, runId);
      const res = verifyWritePathFence(db, runId, leaseA, 9999, propId);
      expect(res.ok).toBe(false);
      const added = readRun(db, runId).slice(before.length).map((e) => e.kind);
      expect(added).not.toContain("unconfirmed_effect");
      expect(added).toContain("lease.lost");
      expect(added).toContain("run.failed");
      const row = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string };
      expect(row.status).toBe("failed");
      releaseWorkspaceLease(db, "run-b", leaseB);
    } finally {
      db.close();
    }
  });
});
