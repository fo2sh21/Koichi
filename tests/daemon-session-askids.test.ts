import { describe, test, expect } from "bun:test";
import { appendEvent, finishRun, openLog, startRun, type LogEvent } from "../src/core/event-log.ts";
import { projectEvent, projectEvents } from "../src/daemon/project.ts";
import { argHash } from "../src/gateway/grants.ts";

function setup(): ReturnType<typeof openLog> {
  const db = openLog(":memory:");
  startRun(db, "r1", { tier: "direct" });
  return db;
}

function log(db: ReturnType<typeof openLog>, kind: string, payload: unknown, extra: object = {}): LogEvent {
  return appendEvent(db, "r1", kind, payload, { actor: "kernel", ...extra });
}

function resolver(db: ReturnType<typeof openLog>): (id: number) => { tool: string; args: unknown } | null {
  return (id: number) => {
    const row = db.query("SELECT kind, payload FROM events WHERE id = ?").get(id) as {
      kind: string;
      payload: string;
    } | null;
    if (!row || row.kind !== "tool.proposed") return null;
    const rec = JSON.parse(row.payload) as Record<string, unknown>;
    if (typeof rec["tool"] !== "string") return null;
    return { tool: rec["tool"], args: "args" in rec ? rec["args"] : {} };
  };
}

describe("daemon session ask correlation", () => {
  test("ask.opened carries argHash over the proposal tool and args", () => {
    const db = setup();
    const args = { path: "src/a.ts", content: "x" };
    const prop = log(db, "tool.proposed", { nodeId: "n1", tool: "write_file", args });
    const paused = log(
      db,
      "run.paused",
      { reason: "awaiting-ask", nodeId: "n1", tool: "write_file", askScope: "once" },
      { parentId: prop.id },
    );
    const [item] = projectEvents(paused, { proposalArgs: resolver(db) });
    expect(item).toMatchObject({ type: "ask.opened", askId: `p${prop.id}`, kind: "tool" });
    if (item?.type !== "ask.opened") throw new Error("unreachable");
    expect(item.argHash).toBe(argHash("write_file", args));
  });

  test("ask.opened omits argHash when the proposal cannot be resolved", () => {
    const db = setup();
    const paused = log(db, "run.paused", { reason: "awaiting-ask", nodeId: "n1", tool: "write_file" });
    const [item] = projectEvents(paused, { proposalArgs: resolver(db) });
    expect(item?.type).toBe("ask.opened");
    if (item?.type !== "ask.opened") throw new Error("unreachable");
    expect("argHash" in item).toBe(false);
  });

  test("ask.resolved without a parent keeps the event ask id", () => {
    const db = setup();
    const prop = log(db, "tool.proposed", { nodeId: "n1", tool: "write_file", args: {} });
    const approved = projectEvent(
      log(db, "ask.resolved", { humanApprovalId: "daemon:c1:p1" }, { actor: "user", parentId: prop.id }),
    );
    expect(approved).toMatchObject({ type: "ask.resolved", askId: `p${prop.id}`, decision: "approved" });
    const ev = log(db, "ask.resolved", { answer: "A" }, { actor: "user" });
    expect(projectEvent(ev)).toMatchObject({ type: "ask.resolved", askId: `e${ev.id}`, decision: "answered" });
  });

  test("run.interrupted projects turn.ended interrupted", () => {
    const db = setup();
    const ev = finishRun(db, "r1", "run.interrupted", { reason: "interrupted" }, "interrupted", { actor: "user" });
    expect(projectEvent(ev)).toMatchObject({ type: "turn.ended", turnId: "r1", status: "interrupted" });
  });
});
