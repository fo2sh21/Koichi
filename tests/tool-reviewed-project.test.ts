import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { projectEvent } from "../src/daemon/project.ts";

function setup(): ReturnType<typeof openLog> {
  const db = openLog(":memory:");
  startRun(db, "r1");
  return db;
}

function reviewed(db: ReturnType<typeof openLog>, over: Record<string, unknown> = {}) {
  return appendEvent(
    db,
    "r1",
    "approval.reviewed",
    {
      askId: "review:r1:42",
      sessionId: "s1",
      callHash: "h",
      category: "readOutside",
      verdict: "allow",
      reason: "read-only probe",
      reviewerModel: "stub/model",
      tokensIn: 1,
      tokensOut: 2,
      costUsd: 0,
      cacheHit: false,
      ...over,
    },
    { actor: "kernel" },
  );
}

describe("approval.reviewed projects to tool.reviewed", () => {
  test("allow maps the proposal id, verdict, reason and model", () => {
    const db = setup();
    expect(projectEvent(reviewed(db))).toMatchObject({
      type: "tool.reviewed",
      turnId: "r1",
      itemId: "42",
      verdict: "allow",
      reason: "read-only probe",
      model: "stub/model",
    });
  });

  test("ask maps the same way", () => {
    const db = setup();
    expect(projectEvent(reviewed(db, { verdict: "ask", reason: "touches outside files" }))).toMatchObject({
      type: "tool.reviewed",
      itemId: "42",
      verdict: "ask",
      reason: "touches outside files",
    });
  });

  test("fallback verdicts are skipped", () => {
    const db = setup();
    for (const reason of ["reviewer-unavailable", "reviewer-unparseable", "reviewer-oversize"]) {
      expect(projectEvent(reviewed(db, { reason }))).toBeNull();
    }
  });

  test("an unparseable askId is skipped", () => {
    const db = setup();
    for (const askId of ["bogus", "review:r1", "review:r1:abc", "review:r1:12x", "review:r1:", ""]) {
      expect(projectEvent(reviewed(db, { askId }))).toBeNull();
    }
  });

  test("a secret in the reason is scrubbed", () => {
    const db = setup();
    const fakeKey = ["sk-ant-", "abc123xyz"].join("");
    const item = projectEvent(reviewed(db, { reason: `fine ${fakeKey} end` }));
    expect(item?.type).toBe("tool.reviewed");
    if (item?.type !== "tool.reviewed") throw new Error("unreachable");
    const prefix = ["sk-", "ant-"].join("");
    expect(item.reason).not.toContain(prefix);
    expect(item.reason).toContain("REDACTED");
  });

  test("a long reason is clipped to 1024 chars", () => {
    const db = setup();
    const item = projectEvent(reviewed(db, { reason: "x".repeat(2000) }));
    expect(item?.type).toBe("tool.reviewed");
    if (item?.type !== "tool.reviewed") throw new Error("unreachable");
    expect(item.reason.length).toBe(1024);
  });
});
