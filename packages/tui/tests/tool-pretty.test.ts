import { describe, expect, test } from "bun:test";
import { prettyToolResult } from "../src/views/tool-pretty.ts";

describe("prettyToolResult", () => {
  test("read_file shows line count and the content", () => {
    const r = prettyToolResult("read_file", JSON.stringify({ content: "a\nb\n", truncated: false }));
    expect(r).toEqual({ summary: "2 lines", body: "a\nb\n" });
  });

  test("list_dir lists entry names, dirs with a slash", () => {
    const r = prettyToolResult("list_dir", JSON.stringify({ entries: [{ path: "src", type: "dir" }, { path: "a.ts", type: "file" }] }));
    expect(r).toEqual({ summary: "2 entries", body: "src/\na.ts" });
  });

  test("todo summarises counts", () => {
    expect(prettyToolResult("todo", JSON.stringify({ counts: { done: 1, in_progress: 0, pending: 2 } }))?.summary).toBe("1 done · 2 pending");
  });

  test("unknown tools and non-JSON pass through", () => {
    expect(prettyToolResult("run_cmd", "{}")).toBeNull();
    expect(prettyToolResult("read_file", "plain text")).toBeNull();
  });
});
