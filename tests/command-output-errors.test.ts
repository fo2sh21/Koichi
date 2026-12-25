import { describe, expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { encodeTranscriptItem } from "../src/core/transcript.ts";
import { SPILL_THRESHOLD } from "../src/context/spill.ts";
import type { RunContext } from "../src/graph/engine/run-context.ts";
import { appendToolResult } from "../src/graph/engine/tool-result.ts";
import { contextExpandTool } from "../src/tools/context.ts";
import type { ToolDef } from "../src/tools/contracts.ts";
import { ghTool } from "../src/tools/gh.ts";
import { gitCommitTool } from "../src/tools/git/git_commit.ts";
import { createRegistry } from "../src/tools/registry.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";

const passes = (n: number) => Array.from({ length: n }, (_, i) => `(pass) suite ${i} > does the expected thing [1.2ms]`);

function shown(lines: string[], tool = runCmdTool, extraTools: ToolDef[] = [contextExpandTool]): { raw: number; seq: number; bytes: number; text: string } {
  const result = { exitCode: 1, output: lines.join("\n"), truncated: false, durationMs: 5 };
  const db = openLog(":memory:");
  try {
    startRun(db, "r1");
    const { seq } = appendEvent(db, "r1", "tool.result", { toolCallId: "c1", output: result }, { actor: "kernel" });
    const rc = { db, runId: "r1", opts: { registry: createRegistry([tool, ...extraTools]) } } as unknown as RunContext;
    const item = appendToolResult(rc, "c1", true, result, "tool", tool.fold)[0]!;
    if (item.kind !== "tool_result") throw new Error("missing tool_result");
    return { raw: result.output.length, seq, bytes: Buffer.byteLength(encodeTranscriptItem(item), "utf8"), text: item.content };
  } finally {
    db.close();
  }
}

describe("long command output keeps its error lines", () => {
  for (const tool of [runCmdTool, ghTool, gitCommitTool]) {
    for (const count of [200, 400, 1500]) {
      for (const position of [0.1, 0.5, 0.9]) {
        test(`${tool.name}: ${count} lines, failure at ${position * 100}%`, () => {
          const lines = passes(count);
          lines[Math.floor(count * position)] = "error: expect(received).toBe(expected) UNIQUE_FAILURE at tests/a.test.ts:42";
          expect(shown(lines, tool).text).toContain("UNIQUE_FAILURE");
        });
      }
    }
  }

  test("the banner gives the real size and the handle that shows everything", () => {
    const { raw, seq, text } = shown(passes(400));
    expect(text).toContain(`[output spilled: ${raw} chars, 400 lines`);
    expect((JSON.parse(text) as { output: string }).output).toContain(`context_expand("o${seq}")`);
  });

  test("the banner does not name context_expand when the run lacks it", () => {
    const { text } = shown(passes(400), runCmdTool, []);
    expect(text).toContain("[output spilled: ");
    expect(text).not.toContain("context_expand");
  });

  for (const width of [160, 400, 900]) {
    test(`60 error lines of ${width} characters fit the budget with the end still shown`, () => {
      const lines = passes(400);
      for (let i = 0; i < 60; i++) lines[100 + i * 4] = `error: E${i}_ ${"x".repeat(width)}`;
      const { bytes, text } = shown(lines);
      expect(bytes).toBeLessThanOrEqual(SPILL_THRESHOLD);
      expect((JSON.parse(text) as { exitCode: number }).exitCode).toBe(1);
      expect(new Set(text.match(/E\d+_/g)).size).toBeGreaterThanOrEqual(20);
      expect(text).toContain("suite 399 ");
    });
  }
});
