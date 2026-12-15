import { defaultRegistry } from "../src/tools/registry.ts";
import { describe, test, expect, afterAll } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/core/sqlite.ts";
import { openLog, startRun } from "../src/core/event-log.ts";
import { createCheckpoint } from "../src/core/checkpoints.ts";
import { triggerForLabel } from "../src/core/checkpoint-columns.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "lma-v6-"));

const colsOf = (db: ReturnType<typeof openLog>) =>
  (db.query("PRAGMA table_info(checkpoints)").all() as { name: string }[]).map((c) => c.name);
const versions = (db: ReturnType<typeof openLog>) =>
  (db.query("SELECT version FROM schema_version ORDER BY version").all() as { version: number }[]).map((r) => r.version);
const hasIndex = (db: ReturnType<typeof openLog>, name: string) =>
  db.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?").get(name) !== null;

const NEW_COLUMNS = [
  "tree_ref",
  "parent_checkpoint_id",
  "branch_id",
  "trigger",
  "irreversible",
  "verifier",
  "skipped",
  "pinned",
  "expired_at",
  "card",
];

/** A v5 database: frozen v3 DDL (checkpoints without the new columns), version rows 1..5, four labelled checkpoints. */
function makeV5Db(path: string): void {
  const db = openDatabase(path, { create: true });
  db.exec(readFileSync(join(import.meta.dir, "fixtures", "schema-v3.sql"), "utf8"));
  db.exec(
    "INSERT INTO schema_version (version) VALUES (1), (2), (3), (4), (5)",
  );
  db.exec("INSERT INTO runs (id, status) VALUES ('r', 'paused')");
  db.exec("INSERT INTO budgets (run_id, max_steps, max_tokens, steps_used, tokens_used) VALUES ('r', 7, 900, 5, 120)");
  db.exec(
    `INSERT INTO events (run_id, seq, actor, kind, payload) VALUES
     ('r', 0, 'kernel', 'run.started', '{}'),
     ('r', 1, 'model', 'model.turn', '{}'),
     ('r', 2, 'model', 'model.turn', '{}'),
     ('r', 3, 'model', 'model.turn', '{}')`,
  );
  db.exec(
    `INSERT INTO checkpoints (run_id, label, event_id, reversible) VALUES
     ('r', 'PRE_TURN', 1, 1),
     ('r', 'PRE_EXEC', 2, 0),
     ('r', 'PRE_RESTORE_3', 3, 1),
     ('r', 'my-label', 4, 1)`,
  );
  db.close();
}

const __scratchDirs: string[] = [];
afterAll(() => {
  for (const d of __scratchDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function scratch(name: string): { root: string; stateDir: string } {
  const base = mkdtempSync(join(tmpdir(), `lma-v6-${process.pid}-${name}-`));
  __scratchDirs.push(base);
  const root = join(base, "proj");
  const stateDir = join(base, "state");
  mkdirSync(root, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, "a.txt"), "A");
  return { root, stateDir };
}

describe("schema v6 checkpoints", () => {
  test("a fresh DB has every new column, pinned defaults to 0, both indexes, version 6", () => {
    const db = openLog(":memory:");
    try {
      for (const c of NEW_COLUMNS) expect(colsOf(db)).toContain(c);
      expect(versions(db)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(hasIndex(db, "idx_checkpoints_run")).toBe(true);
      expect(hasIndex(db, "idx_checkpoints_tree")).toBe(true);
      const row = db.query("PRAGMA table_info(checkpoints)").all() as { name: string; notnull: number; dflt_value: unknown }[];
      expect(row.find((c) => c.name === "pinned")).toMatchObject({ notnull: 1, dflt_value: "0" });
    } finally {
      db.close();
    }
  });

  test("an old v5 DB gains columns, backfills trigger, keeps rows, reaches version 6", () => {
    const path = join(tmp(), "runs.db");
    makeV5Db(path);
    const db = openLog(path);
    try {
      for (const c of NEW_COLUMNS) expect(colsOf(db)).toContain(c);
      expect(versions(db)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(
        db.query("SELECT label, trigger, reversible, pinned FROM checkpoints ORDER BY id").all(),
      ).toEqual([
        { label: "PRE_TURN", trigger: "PRE_TURN", reversible: 1, pinned: 0 },
        { label: "PRE_EXEC", trigger: "PRE_EXEC", reversible: 0, pinned: 0 },
        { label: "PRE_RESTORE_3", trigger: "PRE_RESTORE", reversible: 1, pinned: 0 },
        { label: "my-label", trigger: "NAMED", reversible: 1, pinned: 0 },
      ]);
      expect(
        db.query("SELECT run_id, label, event_id FROM checkpoints ORDER BY id").all(),
      ).toEqual([
        { run_id: "r", label: "PRE_TURN", event_id: 1 },
        { run_id: "r", label: "PRE_EXEC", event_id: 2 },
        { run_id: "r", label: "PRE_RESTORE_3", event_id: 3 },
        { run_id: "r", label: "my-label", event_id: 4 },
      ]);
      expect(hasIndex(db, "idx_checkpoints_run")).toBe(true);
      expect(hasIndex(db, "idx_checkpoints_tree")).toBe(true);
    } finally {
      db.close();
    }
  });

  test("opening twice is idempotent", () => {
    const path = join(tmp(), "runs.db");
    makeV5Db(path);
    const first = openLog(path);
    first.close();
    const db = openLog(path);
    try {
      expect(versions(db)).toEqual([1, 2, 3, 4, 5, 6]);
      for (const c of NEW_COLUMNS) expect(colsOf(db)).toContain(c);
      expect((db.query("SELECT COUNT(*) AS n FROM checkpoints").get() as { n: number }).n).toBe(4);
    } finally {
      db.close();
    }
  });

  test("createCheckpoint writes trigger from the label, explicit trigger wins", () => {
    const { root, stateDir } = scratch("trigger");
    const db = openLog(":memory:");
    try {
      startRun(db, "r");
      const named = createCheckpoint(db, "r", { registry: defaultRegistry(), label: "my-label", projectRoot: root, stateDir });
      const preTurn = createCheckpoint(db, "r", { registry: defaultRegistry(), label: "PRE_TURN", projectRoot: root, stateDir });
      const explicit = createCheckpoint(db, "r", { registry: defaultRegistry(), label: "other", trigger: "POST_EXEC", projectRoot: root, stateDir });
      const trig = (id: number) =>
        (db.query("SELECT trigger FROM checkpoints WHERE id = ?").get(id) as { trigger: string }).trigger;
      expect(trig(named.checkpointId)).toBe("NAMED");
      expect(trig(preTurn.checkpointId)).toBe("PRE_TURN");
      expect(trig(explicit.checkpointId)).toBe("POST_EXEC");
    } finally {
      db.close();
    }
  });

  test("triggerForLabel maps labels", () => {
    expect(triggerForLabel("PRE_TURN")).toBe("PRE_TURN");
    expect(triggerForLabel("PRE_EXEC")).toBe("PRE_EXEC");
    expect(triggerForLabel("PRE_RESTORE_3")).toBe("PRE_RESTORE");
    expect(triggerForLabel("PRE_RESTORE_")).toBe("PRE_RESTORE");
    expect(triggerForLabel("my-label")).toBe("NAMED");
    expect(triggerForLabel("PRE_RESTORE")).toBe("NAMED");
    expect(triggerForLabel("pre_turn")).toBe("NAMED");
    expect(triggerForLabel("")).toBe("NAMED");
  });
});
