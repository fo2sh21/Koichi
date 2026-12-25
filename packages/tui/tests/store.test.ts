import { expect, test } from "bun:test";
import { TuiStore } from "../src/store.ts";

function ev(cursor: number, sessionId: string, item: Record<string, unknown>) {
  return { sessionId, cursor, item };
}

test("delta then durable: durable text wins", () => {
  const s = new TuiStore("s1");
  s.applyNotification("delta", { sessionId: "s1", turnId: "t1", itemId: "m1", stream: "text", chunk: "hel" });
  s.applyNotification("delta", { sessionId: "s1", turnId: "t1", itemId: "m1", stream: "text", chunk: "lo" });
  expect(s.getSnapshot().rows).toHaveLength(1);
  expect(s.getSnapshot().rows[0]).toMatchObject({ kind: "assistant", text: "hello", live: true });
  s.applyNotification("event", ev(1, "s1", { type: "assistant_message", turnId: "t1", itemId: "m1", text: "durable" }));
  const rows = s.getSnapshot().rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ kind: "assistant", text: "durable", live: false });
});

test("replay overlap dropped by cursor", () => {
  const s = new TuiStore("s1");
  s.applyNotification("event", ev(5, "s1", { type: "user_message", turnId: "t1", text: "first" }));
  s.applyNotification("event", ev(3, "s1", { type: "user_message", turnId: "t1", text: "replay" }));
  s.applyNotification("event", ev(5, "s1", { type: "user_message", turnId: "t1", text: "same" }));
  const rows = s.getSnapshot().rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ text: "first" });
});

test("tool_call then tool_result merge with edit", () => {
  const s = new TuiStore("s1");
  s.applyNotification("event", ev(1, "s1", { type: "tool_call", turnId: "t1", itemId: "i9", tool: "edit_file", title: "edit src/a.ts", args: {} }));
  s.applyNotification("delta", { sessionId: "s1", turnId: "t1", itemId: "i9", stream: "tool_output", chunk: "partial" });
  s.applyNotification("event", ev(2, "s1", {
    type: "tool_result",
    turnId: "t1",
    itemId: "i9",
    tool: "edit_file",
    status: "ok",
    summary: "done",
    output: "full output",
    edit: { path: "src/a.ts", added: 3, removed: 1 },
  }));
  const rows = s.getSnapshot().rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    kind: "tool",
    tool: "edit_file",
    status: "ok",
    output: "full output",
    edit: { path: "src/a.ts", added: 3, removed: 1 },
  });
});

test("ask opened then resolved by another client", () => {
  const s = new TuiStore("s1");
  s.applyNotification("event", ev(1, "s1", {
    type: "ask.opened",
    askId: "a1",
    turnId: "t1",
    kind: "tool",
    tool: "run_cmd",
    title: "run tests",
    argHash: "h1",
  }));
  expect(s.getSnapshot().asks).toHaveLength(1);
  expect(s.getSnapshot().turnState).toBe("waiting");
  s.applyNotification("event", ev(2, "s1", {
    type: "ask.resolved",
    askId: "a1",
    decision: "once",
    by: { clientId: "other", kind: "human" },
  }));
  expect(s.getSnapshot().asks).toHaveLength(0);
});

test("turn ended closes open asks of that turn", () => {
  const s = new TuiStore("s1");
  s.applyNotification("event", ev(1, "s1", { type: "turn.started", turnId: "t1", mode: "build", model: "m" }));
  expect(s.getSnapshot().turnState).toBe("running");
  s.applyNotification("event", ev(2, "s1", {
    type: "ask.opened",
    askId: "a1",
    turnId: "t1",
    kind: "tool",
    title: "x",
    argHash: "h",
  }));
  s.applyNotification("event", ev(3, "s1", { type: "turn.ended", turnId: "t1", status: "succeeded" }));
  expect(s.getSnapshot().asks).toHaveLength(0);
  expect(s.getSnapshot().turnState).toBe("idle");
});

test("events of another session are ignored", () => {
  const s = new TuiStore("s1");
  s.applyNotification("event", ev(1, "s2", { type: "user_message", turnId: "t1", text: "nope" }));
  s.applyNotification("delta", { sessionId: "s2", turnId: "t1", itemId: "m1", stream: "text", chunk: "nope" });
  expect(s.getSnapshot().rows).toHaveLength(0);
});

test("mode and model track changes and session record", () => {
  const s = new TuiStore("s1");
  s.setSession({ mode: "plan", model: "a" });
  expect(s.getSnapshot().mode).toBe("plan");
  s.applyNotification("event", ev(1, "s1", { type: "mode.changed", mode: "build", by: "x" }));
  s.applyNotification("event", ev(2, "s1", { type: "model.changed", model: "b", by: "x" }));
  expect(s.getSnapshot().mode).toBe("build");
  expect(s.getSnapshot().model).toBe("b");
});

test("live text keyed by turn stays below durable rows and clears when the message lands", () => {
  const s = new TuiStore("s1");
  s.applyNotification("delta", { sessionId: "s1", turnId: "t1", itemId: "t1", stream: "text", chunk: "Listing" });
  s.applyNotification("event", ev(1, "s1", { type: "user_message", turnId: "t1", text: "list files" }));
  expect(s.getSnapshot().rows.map((r) => r.kind)).toEqual(["user", "assistant"]);
  s.applyNotification("event", ev(2, "s1", { type: "assistant_message", turnId: "t1", itemId: "m7", text: "Listing files." }));
  s.applyNotification("delta", { sessionId: "s1", turnId: "t1", itemId: "t1", stream: "text", chunk: "pong" });
  s.applyNotification("event", ev(3, "s1", { type: "assistant_message", turnId: "t1", itemId: "m8", text: "pong" }));
  const rows = s.getSnapshot().rows;
  expect(rows.map((r) => (r.kind === "assistant" ? r.text : r.kind))).toEqual(["user", "Listing files.", "pong"]);
});

test("turn end clears live rows and reports a non-success status", () => {
  const s = new TuiStore("s1");
  s.applyNotification("event", ev(1, "s1", { type: "turn.started", turnId: "t1", mode: "build", model: "unknown" }));
  s.applyNotification("delta", { sessionId: "s1", turnId: "t1", itemId: "t1", stream: "reasoning", chunk: "hmm" });
  s.applyNotification("event", ev(2, "s1", { type: "turn.ended", turnId: "t1", status: "paused", reason: "provider_error" }));
  const snap = s.getSnapshot();
  expect(snap.model).toBeUndefined();
  expect(snap.turnState).toBe("idle");
  expect(snap.rows).toEqual([{ kind: "error", key: "ev-2", message: "turn paused: provider_error" }]);
});

test("a run ended because it paused shows the message once and how to carry on", () => {
  const s = new TuiStore("s1");
  s.addPending("look at it");
  s.applyNotification("event", ev(1, "s1", { type: "turn.ended", turnId: "t1", status: "paused", reason: "budget_threshold" }));
  s.applyNotification("event", ev(2, "s1", { type: "turn.ended", turnId: "t1", status: "interrupted", reason: "paused (budget_threshold): send a message to carry on" }));
  expect(s.getSnapshot().turnState).toBe("idle");
  expect(s.getSnapshot().rows).toMatchObject([
    { kind: "user", text: "look at it" },
    { kind: "error", message: "turn paused: budget_threshold" },
    { kind: "note", text: "turn paused (budget_threshold): send a message to carry on" },
  ]);
});

test("a rejected unverified turn explains itself", () => {
  const s = new TuiStore("s1");
  s.applyNotification("event", ev(1, "s1", { type: "turn.started", turnId: "t1" }));
  s.applyNotification("event", ev(2, "s1", { type: "turn.ended", turnId: "t1", status: "failed", reason: "unverified_effect" }));
  const err = s.getSnapshot().rows.find((r) => r.kind === "error");
  expect(err && "message" in err ? err.message : "").toBe("turn failed: its changes were not accepted; files it wrote stay on disk (/diff shows them)");
});
