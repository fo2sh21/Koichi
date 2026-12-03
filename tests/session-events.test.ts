import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";
import { verifyProjections } from "../src/core/projections.ts";
import { listProjectedSessions, projectedSession, sessionCost, sessionMaxTurn, sessionTurnRuns } from "../src/core/session-projections.ts";
import { openDatabase } from "../src/core/sqlite.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function createSession(db: ReturnType<typeof openLog>, id: string, projectRoot = "/proj", title?: string) {
  startRun(db, id);
  setRunStatus(db, id, "paused", "kernel");
  appendEvent(
    db,
    id,
    "session.created",
    { projectRoot, mode: "build", ...(title ? { title } : {}) },
    { actor: "kernel" },
  );
}

describe("session events and projections", () => {
  test("full lifecycle projects, lists, and verifies", () => {
    const db = openLog(":memory:");
    try {
      createSession(db, "s1", "/proj", "First");
      startRun(db, "s1-t1");
      appendEvent(db, "s1", "session.turn_started", { runId: "s1-t1", turn: 1 }, { actor: "kernel" });
      appendEvent(
        db,
        "s1-t1",
        "tool.result",
        { ok: true, tool: "read_file", targetHash: "h", effectClass: "read", output: {} },
        { actor: "tool", costUsd: 0.05 },
      );
      appendEvent(db, "s1", "session.renamed", { title: "Renamed" }, { actor: "kernel" });
      appendEvent(db, "s1", "session.mode_changed", { mode: "plan" }, { actor: "kernel" });
      appendEvent(db, "s1", "session.model_changed", { model: "m2" }, { actor: "kernel" });
      appendEvent(db, "s1", "session.handover", { fromRunId: "s1-t1", turn: 2 }, { actor: "kernel" });
      startRun(db, "s1-t2");
      appendEvent(db, "s1", "session.turn_started", { runId: "s1-t2", turn: 2 }, { actor: "kernel" });

      const s = projectedSession(db, "s1");
      expect(s).toMatchObject({
        session_id: "s1",
        project_root: "/proj",
        title: "Renamed",
        mode: "plan",
        model: "m2",
        archived: 0,
        deleted: 0,
        turn_count: 2,
      });
      expect(sessionTurnRuns(db, "s1").map((r) => r.runId)).toEqual(["s1-t1", "s1-t2"]);
      expect(sessionMaxTurn(db, "s1")).toBe(2);
      expect(sessionCost(db, "s1")).toBeCloseTo(0.05, 10);

      const listed = listProjectedSessions(db, {});
      expect(listed.rows.map((r) => r.session_id)).toEqual(["s1"]);
      expect(listed.next).toBeNull();

      expect(verifyProjections(db, "s1").ok).toBe(true);
      expect(verifyProjections(db, "s1-t1").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("archive filter, delete, and paging cursors", () => {
    const db = openLog(":memory:");
    try {
      createSession(db, "a", "/p");
      createSession(db, "b", "/p");
      createSession(db, "c", "/p");
      appendEvent(db, "b", "session.archived", {}, { actor: "kernel" });
      appendEvent(db, "c", "session.deleted", {}, { actor: "kernel" });

      expect(projectedSession(db, "c")).toBeNull();
      expect(listProjectedSessions(db, {}).rows.map((r) => r.session_id).sort()).toEqual(["a", "b"]);
      expect(listProjectedSessions(db, { archived: true }).rows.map((r) => r.session_id)).toEqual(["b"]);
      expect(listProjectedSessions(db, { archived: false }).rows.map((r) => r.session_id)).toEqual(["a"]);

      const page1 = listProjectedSessions(db, { limit: 1 });
      expect(page1.rows).toHaveLength(1);
      expect(page1.next).not.toBeNull();
      const page2 = listProjectedSessions(db, { limit: 1, before: page1.next! });
      expect(page2.rows).toHaveLength(1);
      expect(page2.rows[0].session_id).not.toBe(page1.rows[0].session_id);
      expect(() => listProjectedSessions(db, { before: "nope" })).toThrow(/invalid before cursor/);

      appendEvent(db, "b", "session.unarchived", {}, { actor: "kernel" });
      expect(listProjectedSessions(db, { archived: false }).rows.map((r) => r.session_id).sort()).toEqual(["a", "b"]);
    } finally {
      db.close();
    }
  });

  test("session kinds reject model and tool actors", () => {
    const db = openLog(":memory:");
    try {
      startRun(db, "x");
      setRunStatus(db, "x", "paused", "kernel");
      for (const actor of ["model", "tool"] as const) {
        expect(() =>
          appendEvent(db, "x", "session.created", { projectRoot: "/p", mode: "build" }, { actor }),
        ).toThrow(/requires actor 'kernel' or 'user'/);
      }
      expect(() =>
        appendEvent(db, "x", "session.created", { projectRoot: "/p", mode: "build" }, { actor: "user" }),
      ).not.toThrow();
      expect(verifyProjections(db, "x").ok).toBe(true);
    } finally {
      db.close();
    }
  });

  test("a v5-shape log without session tables opens with tables intact", () => {
    const base = mkdtempSync(join(tmpdir(), "lma-sessmig-"));
    dirs.push(base);
    const path = join(base, "harness.db");
    const db = openLog(path);
    startRun(db, "old-run");
    appendEvent(db, "old-run", "transcript.append", { items: [] }, { actor: "kernel" });
    db.close();

    // Downgrade to the v5 shape: drop the session tables (version stays 6).
    const raw = openDatabase(path, { create: true });
    try {
      raw.exec("DROP TABLE IF EXISTS proj_sessions; DROP TABLE IF EXISTS proj_session_runs;");
      const v = raw.query("SELECT MAX(version) AS v FROM schema_version").get() as { v: number };
      expect(v.v).toBe(6);
    } finally {
      raw.close();
    }

    // Reopening restores the tables without a version bump; old events replay.
    const migrated = openLog(path);
    try {
      const v = migrated.query("SELECT MAX(version) AS v FROM schema_version").get() as { v: number };
      expect(v.v).toBe(6);
      expect(
        migrated.query("SELECT count(*) AS c FROM sqlite_master WHERE name = 'proj_sessions'").get(),
      ).toMatchObject({ c: 1 });
      expect(verifyProjections(migrated, "old-run").ok).toBe(true);
      expect(projectedSession(migrated, "old-run")).toBeNull();

      // The migrated log accepts new session events.
      createSession(migrated, "new-sess", "/p");
      expect(projectedSession(migrated, "new-sess")).toMatchObject({ project_root: "/p", mode: "build" });
    } finally {
      migrated.close();
    }
  });
});

describe("session-columns", () => {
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
    expect(versions).toEqual([1, 2, 3, 4, 5, 6]);
    db.close();
  });
});
