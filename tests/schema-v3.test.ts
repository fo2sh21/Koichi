import { describe, test, expect } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/core/sqlite.ts";
import { appendEvent, budgetWindowStatus, openLog, startRun } from "../src/core/event-log.ts";
import { projectedBudgetWindow, verifyProjections } from "../src/core/projections.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "lma-v3-"));
const versions = (db: ReturnType<typeof openLog>) =>
  (db.query("SELECT version FROM schema_version ORDER BY version").all() as { version: number }[]).map((r) => r.version);
const maxStepsNotNull = (db: ReturnType<typeof openLog>) =>
  (db.query("PRAGMA table_info(budgets)").all() as { name: string; notnull: number }[]).find((c) => c.name === "max_steps")!.notnull;

/** A v2 database built from the frozen v2 DDL, as code before schema v3 left it. */
function makeV2Db(path: string): void {
  const db = openDatabase(path, { create: true });
  db.exec(readFileSync(join(import.meta.dir, "fixtures", "schema-v2.sql"), "utf8"));
  db.exec("INSERT INTO schema_version (version) VALUES (1); INSERT INTO schema_version (version) VALUES (2);");
  db.exec("INSERT INTO runs (id, status) VALUES ('r', 'paused')");
  db.exec("INSERT INTO budgets (run_id, max_steps, max_tokens, steps_used, tokens_used) VALUES ('r', 7, 900, 5, 120)");
  db.exec(
    `INSERT INTO events (run_id, seq, actor, kind, payload) VALUES ('r', 0, 'kernel', 'budget.reset', '{"baseSteps":5,"windowMaxSteps":4}')`,
  );
  db.exec(
    "INSERT INTO proj_budget_window (run_id, base_steps, win_max_steps, last_reset_seq) VALUES ('r', 5, 4, 0)",
  );
  db.close();
}

describe("schema v3 migration", () => {
  test("a v2 database gets nullable max_steps, win_steps_set and proj_transcript, keeping its rows", () => {
    const path = join(tmp(), "runs.db");
    makeV2Db(path);
    const db = openLog(path);
    try {
      expect(versions(db)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(maxStepsNotNull(db)).toBe(0);
      expect(db.query("SELECT run_id, max_steps, max_tokens, steps_used, tokens_used FROM budgets").all()).toEqual([
        { run_id: "r", max_steps: 7, max_tokens: 900, steps_used: 5, tokens_used: 120 },
      ]);
      const w = projectedBudgetWindow(db, "r");
      expect(w.win_steps_set).toBe(1);
      expect(w.win_max_steps).toBe(4);
      expect(budgetWindowStatus(db, "r").windowStepsMax).toBe(4);
      expect(db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'proj_transcript'").get()).not.toBeNull();
      expect(verifyProjections(db, "r")).toEqual({ ok: true, diffs: [] });
      db.exec("INSERT INTO runs (id) VALUES ('n')");
      db.exec("INSERT INTO budgets (run_id, max_steps) VALUES ('n', NULL)");
      expect((db.query("SELECT max_steps FROM budgets WHERE run_id = 'n'").get() as { max_steps: number | null }).max_steps).toBeNull();
    } finally {
      db.close();
    }
  });

  test("the migrated budgets table has the same shape as a fresh one", () => {
    const path = join(tmp(), "runs.db");
    makeV2Db(path);
    const migrated = openLog(path);
    const fresh = openLog(":memory:");
    try {
      for (const t of ["budgets", "proj_budget_window", "proj_transcript"]) {
        expect(migrated.query(`PRAGMA table_info(${t})`).all()).toEqual(fresh.query(`PRAGMA table_info(${t})`).all());
      }
    } finally {
      migrated.close();
      fresh.close();
    }
  });

  test("every pre-M0 (v1) fixture reaches v3 with nullable max_steps and consistent projections", () => {
    const fixtureDir = join(import.meta.dir, "fixtures", "pre-m0");
    for (const name of readdirSync(fixtureDir)) {
      const copy = tmp();
      cpSync(join(fixtureDir, name), copy, { recursive: true });
      const db = openLog(join(copy, "runs.db"));
      try {
        expect(versions(db)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(maxStepsNotNull(db)).toBe(0);
        for (const r of db.query("SELECT id FROM runs").all() as { id: string }[]) {
          expect(verifyProjections(db, r.id)).toEqual({ ok: true, diffs: [] });
        }
      } finally {
        db.close();
      }
    }
  });

  test("startRun writes no steps budget when none is given", () => {
    const db = openLog(":memory:");
    startRun(db, "d");
    expect((db.query("SELECT max_steps FROM budgets WHERE run_id = 'd'").get() as { max_steps: number | null }).max_steps).toBeNull();
    db.close();
  });

  test("budget.reset with windowMaxSteps sets win_steps_set; without it the flag stays 0", () => {
    const db = openLog(":memory:");
    startRun(db, "a");
    appendEvent(db, "a", "budget.reset", { baseSteps: 1 }, { actor: "kernel" });
    expect(projectedBudgetWindow(db, "a").win_steps_set).toBe(0);
    appendEvent(db, "a", "budget.reset", { windowMaxSteps: 9 }, { actor: "kernel" });
    expect(projectedBudgetWindow(db, "a")).toMatchObject({ win_steps_set: 1, win_max_steps: 9 });
    db.close();
  });

  test("12 processes opening the same v2 database at once all succeed and migrate once", async () => {
    const path = join(tmp(), "runs.db");
    makeV2Db(path);
    const eventLog = join(import.meta.dir, "..", "src", "core", "event-log.ts").replace(/\\/g, "/");
    const code = `import { openLog } from "${eventLog}"; openLog(process.argv[1]).close();`;
    const procs = Array.from({ length: 12 }, () => Bun.spawn([process.execPath, "-e", code, path], { stdout: "pipe", stderr: "pipe" }));
    const codes = await Promise.all(procs.map((p) => p.exited));
    const errors = await Promise.all(procs.map((p) => new Response(p.stderr).text()));
    expect(errors.filter((_, i) => codes[i] !== 0)).toEqual([]);
    const db = openLog(path);
    try {
      expect(versions(db)).toEqual([1, 2, 3, 4, 5, 6]);
      expect((db.query("SELECT COUNT(*) AS n FROM budgets").get() as { n: number }).n).toBe(1);
    } finally {
      db.close();
    }
  }, 120_000);
});
