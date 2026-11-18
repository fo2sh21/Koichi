import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, readRun, startRun } from "../src/core/event-log.ts";
import { compactContext } from "../src/graph/gate.ts";

describe("compactContext activeVerifierErrors", () => {
  test("passing one target does not clear an unresolved failure on another target", () => {
    const db = openLog(":memory:");
    startRun(db, "r1");
    appendEvent(db, "r1", "verifier.failed", { nodeId: "v-a", targetNodeId: "a", reason: "a failed" }, { actor: "kernel" });
    appendEvent(db, "r1", "verifier.failed", { nodeId: "v-b", targetNodeId: "b", reason: "b failed" }, { actor: "kernel" });
    appendEvent(db, "r1", "verifier.passed", { nodeId: "v-a", targetNodeId: "a" }, { actor: "kernel" });

    const compacted = compactContext(db, "r1", "mid-run");
    expect(compacted.activeVerifierErrors).toEqual(["b failed"]);
  });

  test("fail, pass, then fail again on the same target keeps only the second reason", () => {
    const db = openLog(":memory:");
    startRun(db, "r2");
    appendEvent(db, "r2", "verifier.failed", { nodeId: "v-a", targetNodeId: "a", reason: "first error" }, { actor: "kernel" });
    appendEvent(db, "r2", "verifier.passed", { nodeId: "v-a", targetNodeId: "a" }, { actor: "kernel" });
    appendEvent(db, "r2", "verifier.failed", { nodeId: "v-a", targetNodeId: "a", reason: "second error" }, { actor: "kernel" });

    const compacted = compactContext(db, "r2", "mid-run");
    expect(compacted.activeVerifierErrors).toEqual(["second error"]);
  });

  test("null targetNodeId keys events by nodeId so v1 pass does not clear v2 failure", () => {
    const db = openLog(":memory:");
    startRun(db, "r3");
    appendEvent(db, "r3", "verifier.failed", { nodeId: "v2", targetNodeId: null, reason: "v2 failed" }, { actor: "kernel" });
    appendEvent(db, "r3", "verifier.passed", { nodeId: "v1", targetNodeId: null }, { actor: "kernel" });

    const compacted = compactContext(db, "r3", "mid-run");
    expect(compacted.activeVerifierErrors).toEqual(["v2 failed"]);
  });

  test("two failures on the same target followed by one pass clears that target's errors", () => {
    const db = openLog(":memory:");
    startRun(db, "r4");
    appendEvent(db, "r4", "verifier.failed", { nodeId: "v-a", targetNodeId: "a", reason: "first" }, { actor: "kernel" });
    appendEvent(db, "r4", "verifier.failed", { nodeId: "v-a", targetNodeId: "a", reason: "second" }, { actor: "kernel" });
    appendEvent(db, "r4", "verifier.passed", { nodeId: "v-a", targetNodeId: "a" }, { actor: "kernel" });

    const compacted = compactContext(db, "r4", "mid-run");
    expect(compacted.activeVerifierErrors).toEqual([]);
  });

  test("appended context.compact event holds the same activeVerifierErrors as the return value", () => {
    const db = openLog(":memory:");
    startRun(db, "r5");
    appendEvent(db, "r5", "verifier.failed", { nodeId: "v-a", targetNodeId: "a", reason: "err-a" }, { actor: "kernel" });
    appendEvent(db, "r5", "verifier.failed", { nodeId: "v-b", targetNodeId: "b", reason: "err-b" }, { actor: "kernel" });
    appendEvent(db, "r5", "verifier.passed", { nodeId: "v-a", targetNodeId: "a" }, { actor: "kernel" });

    const compacted = compactContext(db, "r5", "mid-run");
    const compactEvents = readRun(db, "r5").filter((e) => e.kind === "context.compact");
    expect(compactEvents.length).toBe(1);
    const stored = JSON.parse(compactEvents[0]!.payload) as { activeVerifierErrors: string[] };
    expect(stored.activeVerifierErrors).toEqual(compacted.activeVerifierErrors);
    expect(stored.activeVerifierErrors).toEqual(["err-b"]);
  });

  test("preserves first-failed key order, event reason order, empty-key fallback, and skips unparseable payloads", () => {
    const db = openLog(":memory:");
    startRun(db, "r6");
    appendEvent(db, "r6", "verifier.failed", { nodeId: "v-a", targetNodeId: "a", reason: "a1" }, { actor: "kernel" });
    appendEvent(db, "r6", "verifier.failed", { nodeId: "v-b", targetNodeId: "b", reason: "b1" }, { actor: "kernel" });
    appendEvent(db, "r6", "verifier.failed", { nodeId: "v-a", targetNodeId: "a", reason: "a2" }, { actor: "kernel" });
    appendEvent(db, "r6", "verifier.failed", { reason: "anon1" }, { actor: "kernel" });
    appendEvent(db, "r6", "verifier.failed", { nodeId: "v-c", targetNodeId: "c", reason: 42 }, { actor: "kernel" });
    db.exec("INSERT INTO events (run_id, seq, actor, kind, payload) VALUES ('r6', 10, 'kernel', 'verifier.failed', '{bad-json')");
    db.exec("INSERT INTO events (run_id, seq, actor, kind, payload) VALUES ('r6', 11, 'kernel', 'verifier.passed', '{bad-json')");

    expect(compactContext(db, "r6", "before-anon-pass").activeVerifierErrors).toEqual(["a1", "a2", "b1", "anon1"]);

    appendEvent(db, "r6", "verifier.passed", {}, { actor: "kernel" });
    expect(compactContext(db, "r6", "after-anon-pass").activeVerifierErrors).toEqual(["a1", "a2", "b1"]);
  });
});
