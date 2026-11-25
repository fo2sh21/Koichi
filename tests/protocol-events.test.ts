import { describe, test, expect } from "bun:test";
import { EventParams, DeltaParams } from "../src/protocol/events.ts";

const BASE = { sessionId: "s-1", cursor: 0, at: "2026-01-01T00:00:00Z" };

const ITEMS: Record<string, unknown> = {
  "turn.started": { type: "turn.started", turnId: "t-1", mode: "plan", model: "m-1" },
  "turn.ended": { type: "turn.ended", turnId: "t-1", status: "succeeded" },
  "user_message": { type: "user_message", turnId: "t-1", text: "hi" },
  "assistant_message": { type: "assistant_message", turnId: "t-1", itemId: "i-1", text: "hi" },
  "reasoning": { type: "reasoning", turnId: "t-1", itemId: "i-1", text: "hmm" },
  "tool_call": { type: "tool_call", turnId: "t-1", itemId: "i-1", tool: "read_file", title: "read a.ts", args: { path: "a.ts" } },
  "tool_result": {
    type: "tool_result",
    turnId: "t-1",
    itemId: "i-1",
    tool: "read_file",
    status: "ok",
    summary: "read 10 lines",
    edit: { path: "a.ts", added: 2, removed: 1 },
  },
  "ask.opened": { type: "ask.opened", askId: "a-1", turnId: "t-1", kind: "tool", title: "run this?" },
  "ask.resolved": { type: "ask.resolved", askId: "a-1", decision: "once", by: { clientId: "c-1", kind: "human" } },
  "verifier": { type: "verifier", turnId: "t-1", itemId: "i-1", passed: true, detail: "ok" },
  "compaction": { type: "compaction", turnId: "t-1", before: 100, after: 40 },
  "session.updated": { type: "session.updated", fields: { title: "New" } },
  "mode.changed": { type: "mode.changed", mode: "auto", by: "c-1" },
  "model.changed": { type: "model.changed", model: "m-2", by: "c-1" },
  "steer.queued": { type: "steer.queued", text: "wait" },
  "error": { type: "error", message: "boom" },
};

describe("event items", () => {
  test("all sixteen item types are covered", () => {
    expect(Object.keys(ITEMS)).toHaveLength(16);
  });
  for (const [name, item] of Object.entries(ITEMS)) {
    test(`${name}: valid parses, unknown key fails, missing field fails`, () => {
      expect(EventParams.safeParse({ ...BASE, item }).success).toBe(true);
      const withBogus = { ...BASE, item: { ...(item as Record<string, unknown>), __bogus: 1 } };
      expect(EventParams.safeParse(withBogus).success).toBe(false);
      const keys = Object.keys(item as Record<string, unknown>);
      const breaking = keys.filter((key) => {
        const rest = { ...(item as Record<string, unknown>) };
        delete rest[key];
        return !EventParams.safeParse({ ...BASE, item: rest }).success;
      });
      expect(breaking.length).toBeGreaterThan(0);
    });
  }
  test("an unknown item type fails", () => {
    expect(EventParams.safeParse({ ...BASE, item: { type: "nope.unknown" } }).success).toBe(false);
  });
  test("a delta with an unknown stream fails", () => {
    expect(
      DeltaParams.safeParse({ sessionId: "s-1", turnId: "t-1", itemId: "i-1", stream: "smoke", chunk: "x" }).success,
    ).toBe(false);
  });
});

describe("tool_result.edit", () => {
  const item = {
    type: "tool_result",
    turnId: "t-1",
    itemId: "i-1",
    tool: "write_file",
    status: "ok",
    summary: "wrote",
  };
  const params = (edit: unknown) => ({ ...BASE, item: { ...item, edit } });
  test("non-negative integer counts parse", () => {
    expect(EventParams.safeParse(params({ path: "a.ts", added: 0, removed: 0 })).success).toBe(true);
  });
  test("negative counts fail", () => {
    expect(EventParams.safeParse(params({ path: "a.ts", added: -1, removed: 0 })).success).toBe(false);
    expect(EventParams.safeParse(params({ path: "a.ts", added: 0, removed: -2 })).success).toBe(false);
  });
  test("fractional counts fail", () => {
    expect(EventParams.safeParse(params({ path: "a.ts", added: 1.5, removed: 0 })).success).toBe(false);
  });
  test("a missing count fails", () => {
    expect(EventParams.safeParse(params({ path: "a.ts", added: 1 })).success).toBe(false);
  });
});
