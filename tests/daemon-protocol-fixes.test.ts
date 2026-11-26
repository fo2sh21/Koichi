import { describe, test, expect } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { projectEvent } from "../src/daemon/project.ts";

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
