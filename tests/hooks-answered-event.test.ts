import { expect, test } from "bun:test";
import { appendEvent, openLog, setRunStatus, startRun } from "../src/core/event-log.ts";

test("hook.answered requires actor kernel", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r1");
    setRunStatus(db, "r1", "approved", "kernel");
    setRunStatus(db, "r1", "running", "kernel");
    let failed: unknown;
    try {
      appendEvent(db, "r1", "hook.answered", { hook: "aa" }, { actor: "tool" });
    } catch (e) {
      failed = e;
    }
    expect(failed).toBeInstanceOf(Error);
    expect((failed as Error).message).toContain("kernel-authoritative");
    const ok = appendEvent(db, "r1", "hook.answered", { hook: "aa" }, { actor: "kernel" });
    expect(ok.actor).toBe("kernel");
  } finally {
    db.close();
  }
});
