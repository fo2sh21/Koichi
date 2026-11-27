import { describe, test, expect } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { appendTranscript } from "../src/core/transcript.ts";
import { Fanout, MemorySessionResolver, type FanoutSink } from "../src/daemon/fanout.ts";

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
