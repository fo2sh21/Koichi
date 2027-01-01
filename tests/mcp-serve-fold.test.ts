import { describe, expect, test } from "bun:test";
import type { EventItem } from "../src/protocol/events.ts";
import { SessionView, allowedDecisions, foldEvents } from "../src/runtime/mcp-serve/session-view.ts";

const started = (turnId = "t1"): EventItem => ({ type: "turn.started", turnId, mode: "build", model: "m" });
const user = (text: string, turnId = "t1"): EventItem => ({ type: "user_message", turnId, text });
const assistant = (text: string, turnId = "t1"): EventItem => ({ type: "assistant_message", turnId, itemId: "1", text });
const ended = (status: "succeeded" | "failed" | "done_unverified" | "interrupted" | "paused", turnId = "t1"): EventItem => ({
  type: "turn.ended",
  turnId,
  status,
});
const verifier = (passed: boolean, turnId = "t1"): EventItem => ({
  type: "verifier",
  turnId,
  itemId: "v1",
  passed,
  detail: passed ? "ok" : "mismatch",
});
const askOpened = (overrides: Record<string, unknown> = {}): EventItem =>
  ({
    type: "ask.opened",
    askId: "p1",
    turnId: "t1",
    kind: "tool",
    title: "Run echo hi",
    tool: "run_cmd",
    argHash: "hash-1",
    ...overrides,
  }) as EventItem;
const heldOpened = (heldId = "h1"): EventItem => ({
  type: "action.held",
  heldId,
  turnId: "t1",
  itemId: "1",
  tool: "run_cmd",
  title: "Run ls",
  argHash: "held-hash",
  reason: "needs a person",
  humanOnly: true,
});

describe("session view fold", () => {
  test("idle until a turn starts, then folds answer, checks and conversation", () => {
    const view = foldEvents([started(), user("do it"), assistant("first"), assistant("last"), verifier(true), ended("succeeded")]);
    expect(view.runState()).toBe("finished");
    expect(view.answer).toBe("last");
    expect(view.checks).toBe("passed");
    expect(view.messages()).toEqual([
      { role: "user", text: "do it", turnId: "t1" },
      { role: "assistant", text: "first", turnId: "t1" },
      { role: "assistant", text: "last", turnId: "t1" },
    ]);
    expect(new SessionView().runState()).toBe("idle");
  });

  test("done_unverified and failed turns map to checks and state", () => {
    expect(foldEvents([started(), ended("done_unverified")]).checks).toBe("not_verified");
    const failed = foldEvents([started(), ended("failed")]);
    expect(failed.checks).toBeUndefined();
    expect(failed.runState()).toBe("failed");
    const stopped = foldEvents([started(), ended("interrupted")]);
    expect(stopped.runState()).toBe("stopped");
    expect(stopped.checks).toBeUndefined();
  });

  test("checks come only from the latest verifier event of the turn", () => {
    expect(foldEvents([started(), assistant("plain chat"), ended("succeeded")]).checks).toBeUndefined();
    expect(foldEvents([started(), verifier(true), ended("succeeded")]).checks).toBe("passed");
    expect(foldEvents([started(), verifier(false), ended("succeeded")]).checks).toBe("failed");
    expect(foldEvents([started(), verifier(true), verifier(false), ended("failed")]).checks).toBe("failed");
    expect(foldEvents([started(), verifier(true), ended("failed")]).checks).toBe("passed");
    expect(foldEvents([started(), verifier(true), ended("done_unverified")]).checks).toBe("not_verified");
    expect(foldEvents([started(), verifier(true), verifier(false)]).checks).toBe("failed");
    expect(foldEvents([started(), verifier(false, "other"), ended("succeeded")]).checks).toBeUndefined();
  });

  test("turn end reason stays until a new turn starts or the turn continues", () => {
    const failed = foldEvents([
      started(),
      { type: "turn.ended", turnId: "t1", status: "failed", reason: "model error" },
    ]);
    expect(failed.reason).toBe("model error");
    expect(failed.runState()).toBe("failed");
    const next = new SessionView();
    next.apply(started());
    next.apply({ type: "turn.ended", turnId: "t1", status: "failed", reason: "model error" });
    next.apply(started("t2"));
    expect(next.reason).toBeUndefined();
    const paused = new SessionView();
    paused.apply(started());
    paused.apply(askOpened());
    paused.apply({ type: "turn.ended", turnId: "t1", status: "paused", reason: "waiting for answer" });
    expect(paused.reason).toBe("waiting for answer");
    paused.apply({ type: "ask.resolved", askId: "p1", decision: "approved", by: { clientId: "user", kind: "human" } });
    expect(paused.reason).toBeUndefined();
    expect(paused.runState()).toBe("running");
  });

  test("an open ask needs an answer, and answering resumes the same turn", () => {
    const view = foldEvents([started(), askOpened()]);
    expect(view.runState()).toBe("needs_answer");
    expect(view.isTurnActive()).toBe(true);
    const q = view.questions()[0]!;
    expect(q).toMatchObject({
      askId: "p1",
      kind: "tool",
      title: "Run echo hi",
      tool: "run_cmd",
      argHash: "hash-1",
      text: "Run echo hi",
    });
    expect(q.decisions).toEqual(["once", "run", "session_grant", "session", "deny"]);
    view.apply({ type: "ask.resolved", askId: "p1", decision: "approved", by: { clientId: "user", kind: "human" } });
    expect(view.runState()).toBe("running");
    expect(view.questions()).toEqual([]);
  });

  test("two open questions stay open until both resolve", () => {
    const view = foldEvents([started(), askOpened({ askId: "p1" }), askOpened({ askId: "p2", title: "Second" })]);
    expect(view.questions().map((q) => q.askId)).toEqual(["p1", "p2"]);
    view.apply({ type: "ask.resolved", askId: "p1", decision: "approved", by: { clientId: "user", kind: "human" } });
    expect(view.runState()).toBe("needs_answer");
    expect(view.questions().map((q) => q.askId)).toEqual(["p2"]);
    view.apply({ type: "ask.resolved", askId: "p2", decision: "denied", by: { clientId: "user", kind: "human" } });
    expect(view.runState()).toBe("running");
  });

  test("a terminal turn clears its open questions", () => {
    const view = foldEvents([started(), askOpened(), ended("interrupted")]);
    expect(view.runState()).toBe("stopped");
    expect(view.questions()).toEqual([]);
  });

  test("question decisions follow the user's choices for that question", () => {
    expect(allowedDecisions({ kind: "verification" })).toEqual(["once", "deny"]);
    expect(allowedDecisions({ kind: "tool", grantable: false })).toEqual(["once", "session_grant", "session", "deny"]);
    expect(allowedDecisions({ kind: "tool", sessionAllowable: false })).toEqual(["once", "run", "deny"]);
    expect(allowedDecisions({ kind: "tool", sessionAllowable: true, grantable: false })).toEqual(["once", "session", "deny"]);
    expect(allowedDecisions({ kind: "tool", alwaysAllowable: true, sessionAllowable: false })).toEqual([
      "once",
      "run",
      "session_grant",
      "always",
      "deny",
    ]);
    expect(allowedDecisions({ kind: "ask_user" })).toBeUndefined();
  });

  test("ask_user carries options instead of decisions, and diff preview is shown", () => {
    const askUser = foldEvents([started(), askOpened({ kind: "ask_user", title: "Which?", choices: ["A", "B"], argHash: undefined })]);
    const q = askUser.questions()[0]!;
    expect(q.options).toEqual(["A", "B"]);
    expect(q.decisions).toBeUndefined();
    expect(q.argHash).toBeUndefined();
    const preview = foldEvents([started(), askOpened({ kind: "amendment", title: "Edit", diffPreview: "+line" })]);
    expect(preview.questions()[0]!.diffPreview).toBe("+line");
    expect(preview.questions()[0]!.text).toContain("+line");
  });

  test("held actions need an answer until answered, and a new turn resets the turn fields", () => {
    const view = foldEvents([started(), heldOpened("h1")]);
    expect(view.runState()).toBe("needs_answer");
    expect(view.held()).toEqual([
      { heldId: "h1", title: "Run ls", text: "Run ls\nneeds a person", tool: "run_cmd", reason: "needs a person", argHash: "held-hash", humanOnly: true },
    ]);
    view.apply({
      type: "held.answered",
      heldId: "h1",
      decision: "yes",
      by: { clientId: "user", kind: "human" },
    });
    expect(view.runState()).toBe("running");
    expect(view.held()).toEqual([]);
    view.apply(user("more", "t1"));
    view.apply(assistant("answer one", "t1"));
    view.apply(ended("succeeded", "t1"));
    view.apply(started("t2"));
    expect(view.answer).toBeUndefined();
    expect(view.checks).toBeUndefined();
    expect(view.runState()).toBe("running");
    expect(foldEvents([started("t2"), assistant("answer two", "t2")]).messages()).toHaveLength(1);
  });
});
