import { describe, expect, test } from "bun:test";
import type { EventItem } from "../src/protocol/events.ts";
import { reviewLine } from "../packages/tui/src/review.ts";
import { TuiStore } from "../packages/tui/src/store.ts";

function toolCall(itemId: string): EventItem {
  return { type: "tool_call", turnId: "t1", itemId, tool: "read_file", title: "f.txt", args: {} };
}

function reviewed(itemId: string, verdict: "allow" | "ask", reason: string): EventItem {
  return { type: "tool.reviewed", turnId: "t1", itemId, verdict, reason, model: "stub/model" };
}

function askOpened(askId: string): EventItem {
  return { type: "ask.opened", askId, turnId: "t1", kind: "tool", tool: "read_file", title: "read f.txt" };
}

function feed(store: TuiStore, items: EventItem[]): void {
  items.forEach((item, i) => store.applyEvent({ sessionId: "s1", cursor: i, item }));
}

describe("tui tool.reviewed", () => {
  test("an allow review attaches to the tool row and renders one line", () => {
    const store = new TuiStore("s1");
    feed(store, [toolCall("7"), reviewed("7", "allow", "read-only probe")]);
    const rows = store.getSnapshot().rows;
    const row = rows.find((r) => r.kind === "tool");
    expect(row).toMatchObject({ kind: "tool", review: { verdict: "allow", reason: "read-only probe" } });
    if (row?.kind !== "tool" || row.review === undefined) throw new Error("unreachable");
    expect(reviewLine(row.review)).toBe("auto-approved: read-only probe");
  });

  test("an ask review attaches to the row and to the open ask card, in either order", () => {
    for (const items of [
      [toolCall("7"), askOpened("p7"), reviewed("7", "ask", "outside the task")],
      [toolCall("7"), reviewed("7", "ask", "outside the task"), askOpened("p7")],
    ]) {
      const store = new TuiStore("s1");
      feed(store, items);
      const snap = store.getSnapshot();
      const row = snap.rows.find((r) => r.kind === "tool");
      expect(row).toMatchObject({ review: { verdict: "ask", reason: "outside the task" } });
      if (row?.kind !== "tool" || row.review === undefined) throw new Error("unreachable");
      expect(reviewLine(row.review)).toBe("reviewer asked: outside the task");
      expect(snap.asks[0]?.reviewReason).toBe("outside the task");
    }
  });

  test("an allow review leaves the ask card alone", () => {
    const store = new TuiStore("s1");
    feed(store, [toolCall("7"), askOpened("p7"), reviewed("7", "allow", "read-only probe")]);
    expect(store.getSnapshot().asks[0]?.reviewReason).toBeUndefined();
  });

  test("reviewLine stays on one truncated line", () => {
    expect(reviewLine({ verdict: "ask", reason: "first\nsecond\nthird" })).toBe("reviewer asked: first");
    const long = reviewLine({ verdict: "allow", reason: "y".repeat(500) });
    expect(long).toBe(`auto-approved: ${"y".repeat(239)}…`);
    expect(long).not.toContain("\n");
  });
});
