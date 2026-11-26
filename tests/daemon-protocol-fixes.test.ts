import { describe, test, expect } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { Fanout, MemorySessionResolver, type FanoutSink } from "../src/daemon/fanout.ts";
import { projectEvent } from "../src/daemon/project.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";

function recordingSink(): FanoutSink & { events: { method: string; params: Record<string, unknown> }[] } {
  const sink = {
    events: [] as { method: string; params: Record<string, unknown> }[],
    closed: false,
    bufferedBytes: () => 0,
    send(method: string, params: unknown): void {
      sink.events.push({ method, params: params as Record<string, unknown> });
    },
    close(): void {
      sink.closed = true;
    },
  };
  return sink;
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

describe("projectRunTerminal detail and subReason", () => {
  test("preserves plain reason when detail and subReason are absent or redundant", () => {
    const db = openLog(":memory:");
    startRun(db, "r1", { tier: "direct" });
    expect(projectEvent(appendEvent(db, "r1", "run.failed", { reason: "bad" }, { actor: "kernel" }))).toMatchObject({
      type: "turn.ended",
      status: "failed",
      reason: "bad",
    });
    expect(
      projectEvent(appendEvent(db, "r1", "run.failed", { reason: "bad", detail: "" }, { actor: "kernel" })),
    ).toMatchObject({
      type: "turn.ended",
      status: "failed",
      reason: "bad",
    });
    expect(
      projectEvent(
        appendEvent(db, "r1", "run.failed", { reason: "bad", detail: "bad", subReason: "bad" }, { actor: "kernel" }),
      ),
    ).toMatchObject({
      type: "turn.ended",
      status: "failed",
      reason: "bad",
    });
  });

  test("includes detail and subReason when present and distinct", () => {
    const db = openLog(":memory:");
    startRun(db, "r1", { tier: "direct" });
    expect(
      projectEvent(
        appendEvent(
          db,
          "r1",
          "run.failed",
          { reason: "provider_error", detail: "HTTP 502 upstream down" },
          { actor: "kernel" },
        ),
      ),
    ).toMatchObject({
      type: "turn.ended",
      status: "failed",
      reason: "provider_error: HTTP 502 upstream down",
    });
    expect(
      projectEvent(
        appendEvent(
          db,
          "r1",
          "run.failed",
          { reason: "execution_error", subReason: "lease_conflict", detail: "lease held by another worker" },
          { actor: "kernel" },
        ),
      ),
    ).toMatchObject({
      type: "turn.ended",
      status: "failed",
      reason: "execution_error (lease_conflict): lease held by another worker",
    });
    expect(
      projectEvent(
        appendEvent(
          db,
          "r1",
          "run.failed",
          { reason: "execution_error", subReason: "max_iterations_exceeded" },
          { actor: "kernel" },
        ),
      ),
    ).toMatchObject({
      type: "turn.ended",
      status: "failed",
      reason: "execution_error (max_iterations_exceeded)",
    });
  });

  test("scrubs secrets in detail and clips reason to 4096 chars", () => {
    const db = openLog(":memory:");
    startRun(db, "r1", { tier: "direct" });
    const secret = ["sk", "test9876543210abcdef"].join("-");
    const item = projectEvent(
      appendEvent(
        db,
        "r1",
        "run.failed",
        { reason: "provider_error", detail: `auth failed with ${secret} ${"x".repeat(5000)}` },
        { actor: "kernel" },
      ),
    );
    expect(item?.type).toBe("turn.ended");
    if (item?.type !== "turn.ended") throw new Error("unreachable");
    expect(item.reason).toBeDefined();
    expect(item.reason).not.toContain(secret);
    expect(item.reason).toContain("provider_error:");
    expect(item.reason!.length).toBe(4096);
  });
});

describe("Fanout turn.started mode and model", () => {
  test("emits session mode and model from proj_sessions including plan mode", async () => {
    const db = openLog(":memory:");
    const sessions = new SessionStore(db);
    const created = sessions.create({
      projectRoot: "/repo",
      mode: "plan",
      model: "anthropic/claude-sonnet-4-5",
    });
    const { runId } = sessions.beginTurn(created.sessionId);
    startRun(db, runId, { tier: "direct" });
    appendEvent(db, runId, "run.completed", { summary: "ok" }, { actor: "kernel" });

    const fanout = new Fanout({ db, sessions, pollMs: 50 });
    try {
      const sink = recordingSink();
      const sub = fanout.subscribe(created.sessionId, undefined, sink, "c1");
      await tick();
      const started = sink.events
        .map((e) => e.params["item"] as Record<string, unknown>)
        .find((item) => item["type"] === "turn.started");
      expect(started).toEqual({
        type: "turn.started",
        turnId: runId,
        mode: "plan",
        model: "anthropic/claude-sonnet-4-5",
      });
      sub.unsubscribe();
    } finally {
      fanout.close();
    }
  });

  test("falls back to unknown model when proj_sessions model is empty", async () => {
    const db = openLog(":memory:");
    const sessions = new SessionStore(db);
    const created = sessions.create({ projectRoot: "/repo", mode: "plan" });
    const { runId } = sessions.beginTurn(created.sessionId);
    startRun(db, runId, { tier: "direct" });
    appendEvent(db, runId, "run.completed", { summary: "ok" }, { actor: "kernel" });

    const fanout = new Fanout({ db, sessions, pollMs: 50 });
    try {
      const sink = recordingSink();
      const sub = fanout.subscribe(created.sessionId, undefined, sink, "c1");
      await tick();
      const started = sink.events
        .map((e) => e.params["item"] as Record<string, unknown>)
        .find((item) => item["type"] === "turn.started");
      expect(started).toEqual({
        type: "turn.started",
        turnId: runId,
        mode: "plan",
        model: "unknown",
      });
      sub.unsubscribe();
    } finally {
      fanout.close();
    }
  });

  test("falls back to runs.tier and unknown when proj_sessions row or table is absent", async () => {
    const db = openLog(":memory:");
    startRun(db, "r-auto", { tier: "auto" });
    appendEvent(db, "r-auto", "run.completed", { summary: "done" }, { actor: "kernel" });
    const sessions = new MemorySessionResolver();
    sessions.add("s1", "r-auto");

    const fanout = new Fanout({ db, sessions, pollMs: 50 });
    try {
      const sink1 = recordingSink();
      const sub1 = fanout.subscribe("s1", undefined, sink1, "c1");
      await tick();
      expect(sink1.events[0]?.params["item"]).toEqual({
        type: "turn.started",
        turnId: "r-auto",
        mode: "auto",
        model: "unknown",
      });
      sub1.unsubscribe();

      db.exec("DROP TABLE proj_sessions");
      const sink2 = recordingSink();
      const sub2 = fanout.subscribe("s1", undefined, sink2, "c2");
      await tick();
      expect(sink2.events[0]?.params["item"]).toEqual({
        type: "turn.started",
        turnId: "r-auto",
        mode: "auto",
        model: "unknown",
      });
      sub2.unsubscribe();
    } finally {
      fanout.close();
    }
  });
});
