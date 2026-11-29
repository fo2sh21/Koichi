import { describe, test, expect } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { Fanout, MemorySessionResolver, type FanoutSink } from "../src/daemon/fanout.ts";
import { SessionStore } from "../src/daemon/sessions/store.ts";

function setupDb(): ReturnType<typeof openLog> {
  const db = openLog(":memory:");
  startRun(db, "r1", { tier: "direct" });
  return db;
}

function seedRun(db: ReturnType<typeof openLog>): { proposed: number; result: number; done: number } {
  const proposed = appendEvent(db, "r1", "tool.proposed", { nodeId: "n1", tool: "run_cmd", args: { command: "ls" } }, { actor: "user" });
  const result = appendEvent(
    db,
    "r1",
    "tool.result",
    { nodeId: "n1", proposalId: proposed.id, approvedEventId: proposed.id, tool: "run_cmd", ok: true, output: "ok" },
    { actor: "tool" },
  );
  const done = appendEvent(db, "r1", "run.completed", { summary: "done" }, { actor: "kernel" });
  return { proposed: proposed.id, result: result.id, done: done.id };
}

function recordingSink(overrides: Partial<FanoutSink> = {}): FanoutSink & { events: unknown[]; closedByDaemon: boolean } {
  const sink = {
    events: [] as unknown[],
    closedByDaemon: false,
    closed: false,
    bufferedBytes: () => 0,
    send(method: string, params: unknown): void {
      sink.events.push({ method, params });
    },
    close(): void {
      sink.closed = true;
      sink.closedByDaemon = true;
    },
    ...overrides,
  };
  return sink;
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

describe("daemon fanout", () => {
  test("subscribe replays history with a synthetic turn.started and cursor", async () => {
    const db = setupDb();
    const ids = seedRun(db);
    const sessions = new MemorySessionResolver();
    sessions.add("s1", "r1");
    const fanout = new Fanout({ db, sessions, pollMs: 50 });
    try {
      const sink = recordingSink();
      const sub = fanout.subscribe("s1", undefined, sink, "c1");
      expect(sink.events).toEqual([]);
      await tick();
      const items = sink.events.map((e) => (e as { params: { item: { type: string }; cursor: number } }).params.item.type);
      expect(items[0]).toBe("turn.started");
      expect(items).toEqual(["turn.started", "tool_call", "tool_result", "turn.ended"]);
      expect(sub.cursor).toBe(ids.done);
      sub.unsubscribe();
    } finally {
      fanout.close();
    }
  });

  test("fromCursor skips earlier rows and does not repeat turn.started", async () => {
    const db = setupDb();
    const ids = seedRun(db);
    appendEvent(db, "r1", "plan.state", { planRef: "p" }, { actor: "kernel" });
    const maxId = (db.query("SELECT MAX(id) AS m FROM events").get() as { m: number }).m;
    const sessions = new MemorySessionResolver();
    sessions.add("s1", "r1");
    const fanout = new Fanout({ db, sessions, pollMs: 50 });
    try {
      const sink = recordingSink();
      const sub = fanout.subscribe("s1", ids.proposed, sink, "c1");
      await tick();
      const types = sink.events.map((e) => (e as { params: { item: { type: string } } }).params.item.type);
      expect(types).toEqual(["tool_result", "turn.ended"]);
      expect(sub.cursor).toBe(maxId);
      sub.unsubscribe();
    } finally {
      fanout.close();
    }
  });

  test("live appends wake subscribers without duplicates", async () => {
    const db = setupDb();
    const sessions = new MemorySessionResolver();
    sessions.add("s1", "r1");
    const fanout = new Fanout({ db, sessions, pollMs: 30 });
    try {
      const sink = recordingSink();
      fanout.subscribe("s1", undefined, sink, "c1");
      const before = sink.events.length;
      appendEvent(db, "r1", "run.completed", { summary: "done" }, { actor: "kernel" });
      await tick();
      await tick();
      const after = sink.events.slice(before).map((e) => (e as { params: { item: { type: string } } }).params.item.type);
      expect(after).toEqual(["turn.started", "turn.ended"]);
    } finally {
      fanout.close();
    }
  });

  test("unsubscribe stops delivery and unknown sessions throw", async () => {
    const db = setupDb();
    const sessions = new MemorySessionResolver();
    sessions.add("s1", "r1");
    const fanout = new Fanout({ db, sessions, pollMs: 30 });
    try {
      const sink = recordingSink();
      const sub = fanout.subscribe("s1", undefined, sink, "c1");
      sub.unsubscribe();
      const count = sink.events.length;
      appendEvent(db, "r1", "run.completed", {}, { actor: "kernel" });
      await tick();
      expect(sink.events.length).toBe(count);
      expect(() => fanout.subscribe("nope", undefined, recordingSink(), "c1")).toThrow("unknown session: nope");
    } finally {
      fanout.close();
    }
  });

  test("overwhelmed slow clients are disconnected", async () => {
    const db = setupDb();
    seedRun(db);
    const sessions = new MemorySessionResolver();
    sessions.add("s1", "r1");
    const fanout = new Fanout({ db, sessions, pollMs: 50, highWaterBytes: 10, slowClientMs: 60000 });
    try {
      const sink = recordingSink({ bufferedBytes: () => 10 ** 9 });
      fanout.subscribe("s1", undefined, sink, "c1");
      await tick();
      expect(sink.closedByDaemon).toBe(true);
    } finally {
      fanout.close();
    }
  });

  test("a replay paused by backpressure resumes once the client drains", async () => {
    const db = setupDb();
    seedRun(db);
    const sessions = new MemorySessionResolver();
    sessions.add("s1", "r1");
    const fanout = new Fanout({ db, sessions, pollMs: 20, highWaterBytes: 100, slowClientMs: 60000 });
    try {
      let buffered = 150;
      const sink = recordingSink({ bufferedBytes: () => buffered });
      fanout.subscribe("s1", undefined, sink, "c1");
      await tick();
      expect(sink.events).toEqual([]);
      expect(sink.closedByDaemon).toBe(false);
      buffered = 0;
      await tick();
      await tick();
      const types = sink.events.map((e) => (e as { params: { item: { type: string } } }).params.item.type);
      expect(types).toEqual(["turn.started", "tool_call", "tool_result", "turn.ended"]);
    } finally {
      fanout.close();
    }
  });

  test("tool_call args are scrubbed before they leave the daemon", async () => {
    const db = setupDb();
    appendEvent(db, "r1", "tool.proposed", { nodeId: "n1", tool: "run_cmd", args: { command: "x", password: "hunter22" } }, { actor: "user" });
    const sessions = new MemorySessionResolver();
    sessions.add("s1", "r1");
    const fanout = new Fanout({ db, sessions, pollMs: 50 });
    try {
      const sink = recordingSink();
      fanout.subscribe("s1", undefined, sink, "c1");
      await tick();
      const text = JSON.stringify(sink.events);
      expect(text).not.toContain("hunter22");
    } finally {
      fanout.close();
    }
  });

  test("publishDelta forwards to session subscribers only", () => {
    const db = setupDb();
    const sessions = new MemorySessionResolver();
    sessions.add("s1", "r1");
    const fanout = new Fanout({ db, sessions, pollMs: 50 });
    try {
      const sink = recordingSink();
      fanout.subscribe("s1", undefined, sink, "c1");
      sink.events.length = 0;
      fanout.publishDelta("s1", { sessionId: "s1", turnId: "r1", itemId: "i1", stream: "text", chunk: "hi" });
      expect(sink.events.length).toBe(1);
      expect((sink.events[0] as { method: string }).method).toBe("delta");
      fanout.publishDelta("other", { sessionId: "other", turnId: "r1", itemId: "i1", stream: "text", chunk: "hi" });
      expect(sink.events.length).toBe(1);
      expect(() => fanout.publishDelta("s1", { nope: true })).toThrow();
    } finally {
      fanout.close();
    }
  });
});

describe("daemon-fanout-handover", () => {
  function sink(): FanoutSink & { events: { method: string; params: { item: { type: string; text?: string } } }[] } {
    const s = {
      events: [] as { method: string; params: { item: { type: string; text?: string } } }[],
      closed: false,
      bufferedBytes: () => 0,
      send(method: string, params: unknown): void {
        s.events.push({ method, params: params as { item: { type: string; text?: string } } });
      },
      close(): void {
        s.closed = true;
      },
    };
    return s;
  }

  const user = (text: string) => ({ source: "user" as const, item: { kind: "user_text" as const, text } });
  const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 30));

  describe("fanout skips transcript carried into a new turn", () => {
    test("two turns emit each user message once", async () => {
      const db = openLog(":memory:");
      startRun(db, "s1", { tier: "direct" });
      startRun(db, "s1-t1", { tier: "direct" });
      appendEvent(db, "s1-t1", "plan.state", { planRef: "p" }, { actor: "kernel" });
      appendTranscript(db, "s1-t1", [user("hello")]);
      appendEvent(db, "s1-t1", "run.completed", { summary: "done" }, { actor: "kernel" });
      startRun(db, "s1-t2", { tier: "direct" });
      appendTranscript(db, "s1-t2", [user("hello")]);
      appendEvent(db, "s1-t2", "session.handover", { fromRunId: "s1-t1", runId: "s1-t2", transcriptRefs: [] }, { actor: "kernel" });
      appendEvent(db, "s1-t2", "plan.state", { planRef: "p" }, { actor: "kernel" });
      appendTranscript(db, "s1-t2", [user("second")]);
      const sessions = new MemorySessionResolver();
      sessions.add("s1", "s1");
      sessions.add("s1", "s1-t1");
      sessions.add("s1", "s1-t2");
      const fanout = new Fanout({ db, sessions, pollMs: 50 });
      try {
        const s = sink();
        const sub = fanout.subscribe("s1", undefined, s, "c1");
        await tick();
        const users = s.events.filter((e) => e.params.item.type === "user_message").map((e) => e.params.item.text);
        expect(users).toEqual(["hello", "second"]);
        sub.unsubscribe();
      } finally {
        fanout.close();
      }
    });
  });
});

describe("daemon-protocol-fixes", () => {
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
});
