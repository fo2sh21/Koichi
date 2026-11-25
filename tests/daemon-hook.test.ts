import { describe, test, expect } from "bun:test";
import { appendEvent, finishRun, onEventsAppended, openLog, setRunStatus, startRun, withEventTransaction } from "../src/core/event-log.ts";

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("onEventsAppended", () => {
  test("fires once per tick after appends and status writes", async () => {
    const db = openLog(":memory:");
    startRun(db, "r1", { tier: "direct" });
    let calls = 0;
    const off = onEventsAppended(db, () => calls++);
    appendEvent(db, "r1", "plan.state", { planRef: "a" }, { actor: "kernel" });
    appendEvent(db, "r1", "plan.state", { planRef: "b" }, { actor: "kernel" });
    expect(calls).toBe(0);
    await flush();
    expect(calls).toBe(1);
    setRunStatus(db, "r1", "approved", "kernel");
    await flush();
    expect(calls).toBe(2);
    setRunStatus(db, "r1", "running", "kernel");
    finishRun(db, "r1", "run.completed", {}, "succeeded", { actor: "kernel" });
    await flush();
    expect(calls).toBe(3);
    off();
    appendEvent(db, "r1", "secret.suspect", {}, { actor: "kernel" });
    await flush();
    expect(calls).toBe(3);
    db.close();
  });

  test("a rolled back write leaves no row for readers and a throwing listener is contained", async () => {
    const db = openLog(":memory:");
    startRun(db, "r1", { tier: "direct" });
    const before = (db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    let seen = -1;
    onEventsAppended(db, () => {
      throw new Error("listener boom");
    });
    onEventsAppended(db, () => {
      seen = (db.query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    });
    expect(() =>
      withEventTransaction(db, () => {
        appendEvent(db, "r1", "plan.state", { planRef: "x" }, { actor: "kernel" });
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    await flush();
    expect(seen).toBe(before);
    db.close();
  });
});
