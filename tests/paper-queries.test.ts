import { describe, test, expect } from "bun:test";
import { openLog, startRun, setRunStatus, appendEvent, readRun } from "../src/core/event-log.ts";
import type { SqlDb as Database } from "../src/core/sqlite.ts";
import type { LogEvent } from "../src/core/event-log.ts";

function seed(): Database {
  const db = openLog(":memory:");
  startRun(db, "main", { tier: "plan", profile: "coding", maxSteps: 50 });
  appendEvent(db, "main", "run.proposed", { goal: "fix login bug" }, { actor: "user" });
  setRunStatus(db, "main", "approved", "user");
  const call = appendEvent(
    db,
    "main",
    "tool.called",
    { tool: "read_file", args: { path: "src/auth.ts" } },
    { actor: "model", tokensIn: 1200, tokensOut: 30, costUsd: 0.0004 },
  );
  appendEvent(db, "main", "tool.approved", { by: "policy:read-tier" }, { parentId: call.id, actor: "kernel" });
  appendEvent(
    db,
    "main",
    "tool.result",
    { ok: true, bytes: 4120 },
    { parentId: call.id, actor: "tool", tokensIn: 0, tokensOut: 4100, costUsd: 0.0002 },
  );
  const cp = appendEvent(db, "main", "checkpoint.saved", { label: "before-edit" }, { actor: "kernel" });
  db.query("INSERT INTO checkpoints (run_id, label, event_id) VALUES (?, ?, ?)").run("main", "before-edit", cp.id);
  appendEvent(db, "main", "effect.file_written", { path: "src/auth.ts", bytes: 4188 }, { actor: "tool" });
  setRunStatus(db, "main", "paused", "user");
  startRun(db, "side", { tier: "direct", parentRunId: "main", forkEventId: cp.id });
  appendEvent(db, "side", "tool.result", { ok: true }, { actor: "tool", tokensIn: 500, tokensOut: 100, costUsd: 0.0001 });
  setRunStatus(db, "main", "running", "user");
  return db;
}

describe("paper queries", () => {
  test("replay a run in order", () => {
    const events = readRun(seed(), "main");
    const seqs = events.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(events[0].kind).toBe("run.proposed");
  });

  test("build a recap: last events plus checkpoints", () => {
    const db = seed();
    const tail = db.query("SELECT kind FROM events WHERE run_id = 'main' ORDER BY seq DESC LIMIT 3").all() as {
      kind: string;
    }[];
    const cps = db.query("SELECT label, event_id FROM checkpoints WHERE run_id = 'main'").all();
    expect(tail.length).toBe(3);
    expect(cps).toEqual([{ label: "before-edit", event_id: expect.any(Number) }]);
  });

  test("rebuild run status from events only", () => {
    const db = seed();
    const last = db
      .query("SELECT payload FROM events WHERE run_id = 'main' AND kind = 'run.status' ORDER BY seq DESC LIMIT 1")
      .get() as { payload: string };
    expect(JSON.parse(last.payload)).toEqual({ status: "running" });
  });

  test("bisect checkpoints by id order", () => {
    const db = seed();
    const rows = db.query("SELECT event_id FROM checkpoints WHERE run_id = 'main' ORDER BY event_id ASC").all() as {
      event_id: number;
    }[];
    expect(rows.length).toBe(1);
  });

  test("cost per run and per tool call", () => {
    const db = seed();
    const total = db.query("SELECT SUM(cost_usd) AS c FROM events WHERE run_id = 'main'").get() as { c: number };
    expect(total.c).toBeCloseTo(0.0006, 6);
    const tools = db.query("SELECT SUM(cost_usd) AS c FROM events WHERE run_id = 'main' AND kind LIKE 'tool.%'").get() as { c: number };
    expect(tools.c).toBeCloseTo(0.0006, 6);
  });

  test("who approved a given action", () => {
    const db = seed();
    const row = db.query("SELECT actor, payload FROM events WHERE kind = 'tool.approved'").get() as {
      actor: string;
      payload: string;
    };
    expect(row.actor).toBe("kernel");
    expect(JSON.parse(row.payload)).toEqual({ by: "policy:read-tier" });
  });

  test("which runs exceeded budget", () => {
    const db = seed();
    appendEvent(db, "main", "budget.exceeded", { steps_used: 51 }, { actor: "kernel" });
    const rows = db.query("SELECT DISTINCT run_id FROM events WHERE kind = 'budget.exceeded'").all() as {
      run_id: string;
    }[];
    expect(rows).toEqual([{ run_id: "main" }]);
  });

  test("effect ledger is kind-prefix queryable", () => {
    const rows = readRun(seed(), "main").filter((e: LogEvent) => e.kind.startsWith("effect."));
    expect(rows.map((e) => e.kind)).toEqual(["effect.file_written"]);
  });

  test("token counters match event sums", () => {
    const db = seed();
    const sum = db.query("SELECT SUM(tokens_in + tokens_out) AS t FROM events WHERE run_id = 'side'").get() as {
      t: number;
    };
    const budget = db.query("SELECT tokens_used FROM budgets WHERE run_id = 'side'").get() as { tokens_used: number };
    expect(budget.tokens_used).toBe(sum.t);
  });

  test("fork lineage resolves to parent run and event", () => {
    const db = seed();
    const row = db.query("SELECT parent_run_id, fork_event_id FROM runs WHERE id = 'side'").get() as {
      parent_run_id: string;
      fork_event_id: number;
    };
    expect(row.parent_run_id).toBe("main");
    expect(typeof row.fork_event_id).toBe("number");
  });
});
