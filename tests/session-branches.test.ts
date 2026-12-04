import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { sessionBranches } from "../src/core/session-branches.ts";

type Db = ReturnType<typeof openLog>;

function turn(db: Db, n: number, prompt: string, cost: number): { runId: string; mid: number; end: number } {
  const runId = `ses-t${n}`;
  startRun(db, runId);
  appendEvent(db, "ses", "session.turn_started", { runId, turn: n }, { actor: "kernel" });
  db.exec(`INSERT OR IGNORE INTO proj_session_runs(run_id, turn_run_id, turn) VALUES ('ses', '${runId}', ${n})`);
  appendTranscript(db, runId, [{ source: "user", item: { kind: "user_text", text: prompt } }]);
  const mid = appendEvent(db, runId, "checkpoint.created", { label: "PRE_EXEC" }, { actor: "kernel" }).seq;
  appendEvent(db, runId, "model.response", {}, { actor: "kernel", tokensIn: 100 * n, tokensOut: 10 * n, costUsd: cost });
  const end = appendEvent(db, runId, "run.completed", {}, { actor: "kernel" }).seq;
  return { runId, mid, end };
}

function rewind(db: Db, runId: string, cutSeq: number, extra: Record<string, unknown> = {}) {
  appendEvent(db, "ses", "session.rewound", { checkpointId: 7, runId, cutSeq, restoredPaths: [], ...extra }, { actor: "kernel" });
}

describe("session branches", () => {
  test("no rewind gives one active branch with the whole cost", () => {
    const db = openLog(":memory:");
    startRun(db, "ses");
    turn(db, 1, "first", 0.1);
    turn(db, 2, "second", 0.2);
    const b = sessionBranches(db, "ses");
    expect(b.length).toBe(1);
    expect(b[0]!.active).toBe(true);
    expect(b[0]!.spans.map((s) => s.runId)).toEqual(["ses-t1", "ses-t2"]);
    expect(b[0]!.costUsd).toBeCloseTo(0.3);
    expect(b[0]!.prompt).toBe("first");
    db.close();
  });

  test("a rewind into turn 1 abandons the rest of turn 1 and all of turn 2, with their cost and verdict", () => {
    const db = openLog(":memory:");
    startRun(db, "ses");
    const t1 = turn(db, 1, "first", 0.1);
    const t2 = turn(db, 2, "second", 0.2);
    appendEvent(db, t2.runId, "verifier.failed", { reason: "tests failed: 2" }, { actor: "kernel" });
    rewind(db, t1.runId, t1.mid);
    const t3 = turn(db, 3, "third", 0.4);
    const [active, lost] = sessionBranches(db, "ses");
    expect(active!.spans).toEqual([
      { runId: t1.runId, turn: 1, untilSeq: t1.mid },
      { runId: t3.runId, turn: 3 },
    ]);
    expect(active!.costUsd).toBeCloseTo(0.4);
    expect(active!.forkPoint).toEqual({ checkpointId: 7, runId: t1.runId, cutSeq: t1.mid });
    expect(lost!.active).toBe(false);
    expect(lost!.spans).toEqual([
      { runId: t1.runId, turn: 1, afterSeq: t1.mid },
      { runId: t2.runId, turn: 2 },
    ]);
    expect(lost!.costUsd).toBeCloseTo(0.3);
    expect(lost!.tokens).toEqual({ input: 300, output: 30 });
    expect(lost!.prompt).toBe("second");
    expect(lost!.verdict).toEqual({ ok: false, label: "FAIL", summary: "tests failed: 2" });
    db.close();
  });

  test("a second rewind to the same point adds a second abandoned branch; a files-only rewind adds none", () => {
    const db = openLog(":memory:");
    startRun(db, "ses");
    const t1 = turn(db, 1, "first", 0.1);
    turn(db, 2, "second", 0.2);
    rewind(db, t1.runId, t1.end);
    turn(db, 3, "third", 0.4);
    rewind(db, t1.runId, t1.end, { mode: "files" });
    expect(sessionBranches(db, "ses").length).toBe(2);
    rewind(db, t1.runId, t1.end);
    const all = sessionBranches(db, "ses");
    expect(all.length).toBe(3);
    expect(all[2]!.spans.map((s) => s.runId)).toEqual(["ses-t3"]);
    expect(all[0]!.spans).toEqual([{ runId: t1.runId, turn: 1, untilSeq: t1.end }]);
    db.close();
  });

  test("rewinding to a checkpoint on an abandoned branch switches back to it", () => {
    const db = openLog(":memory:");
    startRun(db, "ses");
    const t1 = turn(db, 1, "first", 0.1);
    const t2 = turn(db, 2, "second", 0.2);
    rewind(db, t1.runId, t1.end);
    turn(db, 3, "third", 0.4);
    rewind(db, t2.runId, t2.end);
    const [active, , second] = sessionBranches(db, "ses");
    expect(active!.spans.map((s) => s.runId)).toEqual(["ses-t1", "ses-t2"]);
    expect(second!.spans.map((s) => s.runId)).toEqual(["ses-t3"]);
    db.close();
  });
});
