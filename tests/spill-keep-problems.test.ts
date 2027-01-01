import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { spill } from "../src/context/spill.ts";
import type { RunContext } from "../src/graph/engine/run-context.ts";
import { appendToolResult } from "../src/graph/engine/tool-result.ts";
import { contextExpandTool } from "../src/tools/context.ts";
import { createRegistry } from "../src/tools/registry.ts";

const DIAG_TEXT =
  "This edit caused 1 new problem:\n<untrusted-diagnostics>\n" +
  `src/a.ts:1:1 error TS2322 ${"E".repeat(1900)}_TAIL\n</untrusted-diagnostics>`;

const fits8000 = (t: string): boolean => Buffer.byteLength(t, "utf8") <= 8000;

describe("spill keep fields", () => {
  test("newProblems stays whole while another long field shrinks", () => {
    const payload = { path: "src/a.ts", diff: "D".repeat(6500), newProblems: DIAG_TEXT };
    const out = spill(JSON.stringify(payload), "blob1", { fits: fits8000, keep: ["newProblems"] });
    expect(fits8000(out)).toBe(true);
    const parsed = JSON.parse(out) as { diff: string; newProblems: string };
    expect(parsed.newProblems).toBe(DIAG_TEXT);
    expect(parsed.diff).toContain("[output spilled: ");
  });

  test("kept fields are shortened like today when no limit step fits", () => {
    const payload = JSON.stringify({ path: "a", newProblems: "P".repeat(9000) });
    const never = (): boolean => false;
    expect(spill(payload, "blob", { fits: never, keep: ["newProblems"] })).toBe(
      spill(payload, "blob", { fits: never }),
    );
  });

  test("results without newProblems stay byte-identical", () => {
    const payload = JSON.stringify({ path: "a", diff: "D".repeat(9000), existedBefore: true });
    expect(spill(payload, "blob", { fits: fits8000, keep: ["newProblems"] })).toBe(
      spill(payload, "blob", { fits: fits8000 }),
    );
  });
});

describe("appendToolResult keeps newProblems for file edits only", () => {
  function stored(tool: string): { diff: string; newProblems: string } {
    const db = openLog(":memory:");
    try {
      startRun(db, "r1");
      const content = { path: "src/a.ts", diff: "D".repeat(6500), newProblems: DIAG_TEXT };
      appendEvent(db, "r1", "tool.result", { tool, output: content }, { actor: "tool" });
      const rc = { db, runId: "r1", opts: { registry: createRegistry([contextExpandTool]) } } as unknown as RunContext;
      const item = appendToolResult(rc, "c1", true, content, "tool")[0]!;
      if (item.kind !== "tool_result") throw new Error("missing tool_result");
      return JSON.parse(item.content) as { diff: string; newProblems: string };
    } finally {
      db.close();
    }
  }

  test("edit_file, write_file and hashline_edit keep newProblems whole", () => {
    for (const tool of ["edit_file", "write_file", "hashline_edit"]) {
      const parsed = stored(tool);
      expect(parsed.newProblems).toBe(DIAG_TEXT);
      expect(parsed.diff).toContain("[output spilled: ");
    }
  });

  test("other tools and MCP tools still shorten newProblems", () => {
    for (const tool of ["read_file", "srv__edit_file", "mcp_call"]) {
      const parsed = stored(tool);
      expect(parsed.newProblems).not.toBe(DIAG_TEXT);
      expect(parsed.newProblems).not.toContain("_TAIL");
    }
  });
});
