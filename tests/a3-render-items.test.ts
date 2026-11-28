import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, startRun, type LogEvent } from "../src/core/event-log.ts";
import { projectEvent } from "../src/daemon/project.ts";
import { renderMarkdown } from "../src/daemon/sessions/export-render.ts";

const FAKE_KEY = ["AKIA", "IOSFODNN7EXAMPLE"].join("");

function setup(): ReturnType<typeof openLog> {
  const db = openLog(":memory:");
  startRun(db, "r1", { tier: "direct" });
  return db;
}

function log(db: ReturnType<typeof openLog>, kind: string, payload: unknown, extra: object = {}): LogEvent {
  return appendEvent(db, "r1", kind, payload, { actor: "kernel", ...extra });
}

describe("a3 render items", () => {
  test("tool.denied carries the scrubbed reason on ask.resolved", () => {
    const db = setup();
    const item = projectEvent(log(db, "tool.denied", { nodeId: "n1", proposalId: 42, tool: "x", reason: "no way" }));
    expect(item).toMatchObject({ type: "ask.resolved", askId: "p42", decision: "denied", reason: "no way" });
  });

  test("tool.denied without a reason projects no reason", () => {
    const db = setup();
    const item = projectEvent(log(db, "tool.denied", { nodeId: "n1", proposalId: 42, tool: "x" }));
    expect(item).toMatchObject({ type: "ask.resolved", decision: "denied" });
    expect(item).not.toHaveProperty("reason");
  });

  test("tool.denied scrubs secrets from the reason", () => {
    const db = setup();
    const item = projectEvent(log(db, "tool.denied", { nodeId: "n1", proposalId: 42, tool: "x", reason: `blocked ${FAKE_KEY} nope` }));
    expect(item).toMatchObject({ type: "ask.resolved", decision: "denied" });
    if (item?.type !== "ask.resolved") throw new Error("unreachable");
    expect(item.reason).not.toContain(FAKE_KEY);
  });

  test("tool.denied clips a long reason to 1024 chars", () => {
    const db = setup();
    const item = projectEvent(log(db, "tool.denied", { nodeId: "n1", proposalId: 42, tool: "x", reason: `a${"b".repeat(2000)}` }));
    expect(item?.type).toBe("ask.resolved");
    if (item?.type !== "ask.resolved") throw new Error("unreachable");
    expect(item.reason?.length).toBe(1024);
  });

  test("user denials keep their reason when present", () => {
    const db = setup();
    const item = projectEvent(log(db, "ask.resolved", { denied: true, reason: "too risky" }, { actor: "user" }));
    expect(item).toMatchObject({ type: "ask.resolved", decision: "denied", reason: "too risky" });
  });

  test("skipped batch calls project to a skipped result", () => {
    const db = setup();
    const prop = log(db, "tool.proposed", { nodeId: "n1", tool: "run_cmd", args: {} });
    const item = projectEvent(
      log(db, "tool.result", { nodeId: "n1", proposalId: prop.id, tool: "run_cmd", ok: false, reason: "skipped_after_failure" }),
    );
    expect(item).toMatchObject({
      type: "tool_result",
      status: "skipped",
      summary: "skipped: an earlier call in this batch failed",
    });
  });

  test("failed results surface the error field instead of bare error", () => {
    const db = setup();
    const item = projectEvent(log(db, "tool.result", { nodeId: "n1", tool: "run_cmd", ok: false, error: "boom happened" }));
    expect(item).toMatchObject({ type: "tool_result", status: "error", summary: "boom happened" });
  });

  test("failed results with output still summarize the output", () => {
    const db = setup();
    const item = projectEvent(log(db, "tool.result", { nodeId: "n1", tool: "run_cmd", ok: false, output: "first\nsecond" }));
    expect(item).toMatchObject({ type: "tool_result", status: "error", summary: "first" });
  });

  test("export prints the denial reason", () => {
    const rendered = renderMarkdown({
      type: "ask.resolved",
      askId: "p42",
      decision: "denied",
      by: { clientId: "k", kind: "agent" },
      reason: "no way",
    });
    expect(rendered).toContain("resolved: denied: no way");
  });

  test("export omits the reason when absent", () => {
    const rendered = renderMarkdown({
      type: "ask.resolved",
      askId: "p42",
      decision: "denied",
      by: { clientId: "k", kind: "agent" },
    });
    expect(rendered).toBe("- ask p42 resolved: denied");
  });
});
