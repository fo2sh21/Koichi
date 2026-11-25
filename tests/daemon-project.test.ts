import { describe, test, expect } from "bun:test";
import { appendEvent, openLog, startRun, type LogEvent } from "../src/core/event-log.ts";
import { readDbBlob } from "../src/core/db-blobs.ts";
import { decodeTranscriptItem, ingestTranscriptItems } from "../src/core/transcript.ts";
import { projectEvent, projectEvents } from "../src/daemon/project.ts";

function setup(): ReturnType<typeof openLog> {
  const db = openLog(":memory:");
  startRun(db, "r1", { tier: "direct" });
  return db;
}

function log(db: ReturnType<typeof openLog>, kind: string, payload: unknown, extra: object = {}): LogEvent {
  return appendEvent(db, "r1", kind, payload, { actor: "kernel", ...extra });
}

function loader(db: ReturnType<typeof openLog>): (ref: string) => unknown {
  return (ref: string) => decodeTranscriptItem(readDbBlob(db, ref).toString("utf8"));
}

describe("daemon projectEvent", () => {
  test("tool.proposed maps run_cmd to a titled tool_call", () => {
    const db = setup();
    const ev = log(db, "tool.proposed", { nodeId: "n1", tool: "run_cmd", args: { command: "ls -la\nsecond" } });
    const item = projectEvent(ev);
    expect(item?.type).toBe("tool_call");
    expect(item).toMatchObject({ turnId: "r1", itemId: String(ev.id), tool: "run_cmd", title: "ls -la" });
  });

  test("tool.proposed maps file tools to their path title", () => {
    const db = setup();
    const ev = log(db, "tool.proposed", { nodeId: "n1", tool: "write_file", args: { path: "src/a.ts", content: "x" } });
    const item = projectEvent(ev);
    expect(item).toMatchObject({ type: "tool_call", title: "src/a.ts" });
    expect(projectEvent(log(db, "tool.proposed", { nodeId: "n1" }))).toBeNull();
  });

  test("tool.result maps ok and error with the proposal item id", () => {
    const db = setup();
    const prop = log(db, "tool.proposed", { nodeId: "n1", tool: "run_cmd", args: {} });
    const ok = log(
      db,
      "tool.result",
      { nodeId: "n1", proposalId: prop.id, approvedEventId: prop.id, tool: "run_cmd", ok: true, output: "line1\nline2" },
      { actor: "tool" },
    );
    const item = projectEvent(ok);
    expect(item).toMatchObject({ type: "tool_result", itemId: String(prop.id), status: "ok", summary: "line1" });
    const err = log(
      db,
      "tool.result",
      { nodeId: "n1", proposalId: prop.id, approvedEventId: prop.id, tool: "run_cmd", ok: false, error: "nope" },
      { actor: "tool" },
    );
    expect(projectEvent(err)).toMatchObject({ type: "tool_result", status: "error" });
  });

  test("tool.result truncates huge output and flags it", () => {
    const db = setup();
    const ev = log(
      db,
      "tool.result",
      { nodeId: "n1", tool: "run_cmd", ok: true, output: "z".repeat(70000) },
      { actor: "tool" },
    );
    const item = projectEvent(ev);
    expect(item?.type).toBe("tool_result");
    if (item?.type !== "tool_result") throw new Error("unreachable");
    expect(item.truncated).toBe(true);
    expect(item.output?.length).toBe(65536);
  });

  test("denials and approvals map to ask.resolved", () => {
    const db = setup();
    const denied = projectEvent(log(db, "tool.denied", { nodeId: "n1", proposalId: 42, tool: "x", reason: "no" }));
    expect(denied).toMatchObject({ type: "ask.resolved", askId: "p42", decision: "denied" });
    const approved = projectEvent(
      log(db, "tool.approved", { nodeId: "n1", proposalId: 7, tool: "x", humanApprovalId: "h1" }),
    );
    expect(approved).toMatchObject({ type: "ask.resolved", askId: "p7", decision: "approved" });
    expect(projectEvent(log(db, "tool.approved", { nodeId: "n1", tool: "x" }))).toBeNull();
  });

  test("run.paused awaiting-ask opens an ask, other reasons end the turn paused", () => {
    const db = setup();
    const prop = log(db, "tool.proposed", { nodeId: "n1", tool: "write_file", args: {} });
    const opened = projectEvent(
      log(db, "run.paused", { nodeId: "n1", tool: "write_file", reason: "awaiting-ask", question: "proceed?", options: ["yes", "no"] }, { parentId: prop.id }),
    );
    expect(opened).toMatchObject({ type: "ask.opened", askId: `p${prop.id}`, kind: "tool", title: "proceed?" });
    const amendment = projectEvent(log(db, "run.paused", { reason: "awaiting-amendment" }));
    expect(amendment?.type).toBe("ask.opened");
    expect(amendment).toMatchObject({ kind: "amendment" });
    const paused = projectEvent(log(db, "run.paused", { reason: "awaiting-grant" }));
    expect(paused).toMatchObject({ type: "turn.ended", status: "paused" });
  });

  test("ask.resolved rows map by payload shape", () => {
    const db = setup();
    expect(projectEvent(log(db, "ask.resolved", { answer: "yes" }))).toMatchObject({
      type: "ask.resolved",
      decision: "answered",
    });
    expect(projectEvent(log(db, "ask.resolved", { denied: true }))).toMatchObject({
      type: "ask.resolved",
      decision: "denied",
    });
    expect(projectEvent(log(db, "ask.resolved", { humanApprovalId: "h" }))).toMatchObject({
      type: "ask.resolved",
      decision: "approved",
    });
    expect(projectEvent(log(db, "ask.resolved", {}))).toBeNull();
  });

  test("terminal run rows map to turn.ended statuses", () => {
    const db = setup();
    expect(projectEvent(log(db, "run.completed", { summary: "done" }))).toMatchObject({
      type: "turn.ended",
      status: "succeeded",
    });
    expect(projectEvent(log(db, "run.failed", { reason: "bad" }))).toMatchObject({
      type: "turn.ended",
      status: "failed",
    });
    expect(projectEvent(log(db, "run.done_unverified", { summary: "x" }))).toMatchObject({
      type: "turn.ended",
      status: "done_unverified",
    });
    const statusRow: LogEvent = {
      id: 999,
      run_id: "r1",
      parent_id: null,
      seq: 99,
      ts: "2026-01-01T00:00:00.000Z",
      actor: "kernel",
      kind: "run.status",
      payload_v: 1,
      payload: JSON.stringify({ status: "running" }),
      tokens_in: null,
      tokens_out: null,
      cost_usd: null,
    };
    expect(projectEvent(statusRow)).toBeNull();
  });

  test("verifier and compaction rows map", () => {
    const db = setup();
    expect(projectEvent(log(db, "verifier.passed", { verifierKind: "noop_read_only" }))).toMatchObject({
      type: "verifier",
      passed: true,
    });
    expect(projectEvent(log(db, "verifier.failed", { reason: "hash mismatch" }))).toMatchObject({
      type: "verifier",
      passed: false,
    });
    expect(
      projectEvent(log(db, "governor.compacted", { steps: [{ tokensBefore: 100, tokensAfter: 60 }] })),
    ).toMatchObject({ type: "compaction", before: 100, after: 60 });
    expect(projectEvent(log(db, "transcript.rewrite", { kind: "compaction", supersedes: [1, 2], items: [3] }))).toMatchObject({
      type: "compaction",
      before: 2,
      after: 1,
    });
  });

  test("transcript.append projects user text, assistant text, and reasoning", () => {
    const db = setup();
    const load = loader(db);
    const user = ingestTranscriptItems(db, [{ source: "user", item: { kind: "user_text", text: "hello" } }]);
    const userEv = log(db, "transcript.append", { items: user.meta });
    expect(projectEvent(userEv, { loadBlob: load })).toMatchObject({ type: "user_message", text: "hello" });
    const asst = ingestTranscriptItems(db, [
      { source: "model", item: { kind: "assistant", text: "hi", reasoning: [], toolCalls: [] } },
    ]);
    const asstEv = log(db, "transcript.append", { items: asst.meta });
    expect(projectEvent(asstEv, { loadBlob: load })).toMatchObject({ type: "assistant_message", text: "hi" });
    const think = ingestTranscriptItems(db, [
      {
        source: "model",
        item: { kind: "assistant", text: "", reasoning: [{ field: "thinking", text: "hmm" }], toolCalls: [] },
      },
    ]);
    const thinkEv = log(db, "transcript.append", { items: think.meta });
    expect(projectEvent(thinkEv, { loadBlob: load })).toMatchObject({ type: "reasoning", text: "hmm" });
    expect(projectEvent(userEv)).toBeNull();
  });

  test("an assistant item with reasoning and text yields both, reasoning first", () => {
    const db = setup();
    const both = ingestTranscriptItems(db, [
      { source: "model", item: { kind: "assistant", text: "done", reasoning: [{ field: "thinking", text: "plan" }], toolCalls: [] } },
    ]);
    const ev = log(db, "transcript.append", { items: both.meta });
    const items = projectEvents(ev, { loadBlob: loader(db) });
    expect(items.map((i) => i.type)).toEqual(["reasoning", "assistant_message"]);
    const ids = items.map((i) => (i as { itemId: string }).itemId);
    expect(new Set(ids).size).toBe(2);
  });

  test("unmapped kinds and bad payloads return null", () => {
    const db = setup();
    expect(projectEvent(log(db, "plan.state", { planRef: "x" }))).toBeNull();
    expect(projectEvent(log(db, "secret.suspect", {}))).toBeNull();
    const bad = log(db, "tool.result", { ok: true });
    const broken = { ...bad, payload: "{oops" };
    expect(projectEvent(broken)).toBeNull();
  });
});
