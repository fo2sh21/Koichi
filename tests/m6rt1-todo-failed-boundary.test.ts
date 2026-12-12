import { describe, expect, test } from "bun:test";
import { findBoundary } from "../src/context/break-points.ts";

const row = (seq: number, kind: string, payload: unknown) => ({ seq, kind, payload: JSON.stringify(payload) });

describe("break points: failed todo update", () => {
  test("a rejected todo update is not a boundary", () => {
    const rows = [
      row(10, "tool.proposed", { tool: "todo", args: { items: [{ content: "a", status: "done" }] } }),
      row(11, "tool.result", { tool: "todo", ok: false, error: "at most one in_progress item" }),
    ];
    expect(findBoundary(rows)).toBeNull();
  });

  test("a rejected update does not mark its items done for a later update", () => {
    const rows = [
      row(10, "tool.proposed", { tool: "todo", args: { items: [{ content: "a", status: "done" }] } }),
      row(11, "tool.result", { tool: "todo", ok: false, error: "at most one in_progress item" }),
      row(12, "tool.proposed", { tool: "todo", args: { items: [{ content: "a", status: "done" }] } }),
      row(13, "tool.result", { tool: "todo", ok: true, output: { ok: true } }),
    ];
    expect(findBoundary(rows)).toEqual({ kind: "todo", seq: 13 });
  });
});
