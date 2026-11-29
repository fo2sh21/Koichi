import { describe, test, expect } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { rmSync, realpathSync } from "node:fs";
import {
  openLog,
  startRun,
  setRunStatus,
  appendEvent,
  readRun,
  budgetStatus,
  rebuildProjections,
} from "../src/core/event-log.ts";

describe("event log v1", () => {
  test("schema applies and version recorded", () => {
    const db = openLog(":memory:");
    const row = db.query("SELECT version FROM schema_version").get() as { version: number };
    expect(row.version).toBe(1);
  });

  test("append/read round-trip with seq ordering", () => {
    const db = openLog(":memory:");
    startRun(db, "r1");
    const e1 = appendEvent(db, "r1", "run.proposed", { tier: "direct" }, { actor: "user" });
    const e2 = appendEvent(db, "r1", "run.approved", {}, { parentId: e1.id, actor: "user" });
    expect(e2.parent_id).toBe(e1.id);
    expect(e2.seq).toBe(e1.seq + 1);
    const events = readRun(db, "r1");
    expect(events.map((e) => e.kind)).toEqual(["run.proposed", "run.approved"]);
  });

  test("tier and profile stored separately", () => {
    const db = openLog(":memory:");
    startRun(db, "r2", { tier: "plan", profile: "coding" });
    const run = db.query("SELECT tier, profile, status FROM runs WHERE id = 'r2'").get() as {
      tier: string;
      profile: string;
      status: string;
    };
    expect(run.tier).toBe("plan");
    expect(run.profile).toBe("coding");
    expect(run.status).toBe("proposed");
  });

  test("events reject UPDATE and DELETE", () => {
    const db = openLog(":memory:");
    startRun(db, "r3");
    appendEvent(db, "r3", "run.proposed", {}, { actor: "user" });
    expect(() => db.exec("UPDATE events SET kind = 'x'")).toThrow("append-only");
    expect(() => db.exec("DELETE FROM events")).toThrow("append-only");
    expect(readRun(db, "r3").length).toBe(1);
  });

  test("secret values redacted at write time", () => {
    const db = openLog(":memory:");
    startRun(db, "r4");
    appendEvent(db, "r4", "tool.called", { args: { api_key: "sk-live-123", q: " Actual query" } }, { actor: "model" });
    const stored = JSON.parse(readRun(db, "r4")[0].payload) as { args: Record<string, string> };
    expect(stored.args.api_key).toBe("[REDACTED]");
    expect(stored.args.q).toBe(" Actual query");
  });

  test("oversize payload refused with artifact pointer hint", () => {
    const db = openLog(":memory:");
    startRun(db, "r5");
    expect(() => appendEvent(db, "r5", "tool.result", { blob: "x".repeat(300000) }, { actor: "tool" })).toThrow(
      "artifact:<hash>",
    );
  });

  test("foreign key to missing run refused", () => {
    const db = openLog(":memory:");
    expect(() => appendEvent(db, "nope", "run.proposed", {}, { actor: "user" })).toThrow();
  });

  test("concurrent writers get distinct seq values", () => {
    const path = join(realpathSync(tmpdir()), `lma-seq-${Date.now()}.db`);
    const a = openLog(path);
    const b = openLog(path);
    try {
      startRun(a, "race");
      for (let i = 0; i < 20; i++) {
        appendEvent(a, "race", "step", { w: "a" }, { actor: "tool" });
        appendEvent(b, "race", "step", { w: "b" }, { actor: "tool" });
      }
      const seqs = readRun(a, "race").map((e) => e.seq).sort((x, y) => x - y);
      expect(seqs).toEqual(Array.from({ length: 40 }, (_, i) => i));
    } finally {
      a.close();
      b.close();
      for (const sfx of ["", "-wal", "-shm"]) rmSync(path + sfx, { force: true });
    }
  });

  test("projections rebuild from the log", () => {
    const db = openLog(":memory:");
    startRun(db, "r6", { maxSteps: 1000 });
    appendEvent(db, "r6", "model.turn", {}, { actor: "model", tokensIn: 100, tokensOut: 50 });
    appendEvent(db, "r6", "tool.result", {}, { actor: "tool", tokensIn: 10, tokensOut: 200 });
    setRunStatus(db, "r6", "approved", "kernel");
    setRunStatus(db, "r6", "running", "kernel");
    db.exec("UPDATE runs SET status = 'proposed' WHERE id = 'r6'");
    db.exec("UPDATE budgets SET steps_used = 0, tokens_used = 0 WHERE run_id = 'r6'");
    const rebuilt = rebuildProjections(db, "r6");
    expect(rebuilt).toEqual({ status: "running", steps: 1, tokens: 360, cost: 0 });
  });

  test("budget status is advisory, never throws", () => {
    const db = openLog(":memory:");
    startRun(db, "r7", { maxSteps: 2 });
    appendEvent(db, "r7", "model.turn", { ok: true }, { actor: "model" });
    appendEvent(db, "r7", "model.turn", { ok: true }, { actor: "model" });
    appendEvent(db, "r7", "tool.denied", { reason: "x" }, { actor: "kernel" });
    expect(budgetStatus(db, "r7").exceeded).toBe(true);
    expect(readRun(db, "r7").length).toBe(3);
  });

  test("circular payload logged with marker, not a crash", () => {
    const db = openLog(":memory:");
    startRun(db, "r8");
    const payload: Record<string, unknown> = { a: 1 };
    payload.self = payload;
    const e = appendEvent(db, "r8", "tool.result", payload, { actor: "tool" });
    expect(JSON.parse(e.payload)).toMatchObject({ a: 1, self: "[Circular]" });
  });

  test("bigint payload logged as tagged string", () => {
    const db = openLog(":memory:");
    startRun(db, "r9");
    const e = appendEvent(db, "r9", "tool.result", { n: 10n }, { actor: "tool" });
    expect(JSON.parse(e.payload)).toEqual({ n: "bigint:10" });
  });

  test("rebuild survives corrupt and forged status rows", () => {
    const db = openLog(":memory:");
    startRun(db, "r10");
    setRunStatus(db, "r10", "approved", "kernel");
    setRunStatus(db, "r10", "running", "kernel");
    db.exec("INSERT INTO events (run_id, seq, actor, kind, payload) VALUES ('r10', 99, 'kernel', 'run.status', 'not-json{{{')");
    db.exec("INSERT INTO events (run_id, seq, actor, kind, payload) VALUES ('r10', 100, 'kernel', 'run.status', '{\"status\":\"pwned\"}')");
    expect(rebuildProjections(db, "r10").status).toBe("running");
  });

  test("status event and projection update are atomic", () => {
    const db = openLog(":memory:");
    startRun(db, "r11");
    setRunStatus(db, "r11", "approved", "kernel");
    setRunStatus(db, "r11", "running", "kernel");
    setRunStatus(db, "r11", "succeeded", "kernel");
    const row = db.query("SELECT status FROM runs WHERE id = 'r11'").get() as { status: string };
    expect(row.status).toBe("succeeded");
    expect(rebuildProjections(db, "r11").status).toBe("succeeded");
  });
});
