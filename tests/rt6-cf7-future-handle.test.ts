import { expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { contextFoldTool } from "../src/tools/context.ts";

test("context_fold rejects future s handles like future seq ranges", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    appendEvent(db, "r", "tool.result", { tool: "run_cmd", ok: true, output: { stdout: "hi" } }, { actor: "kernel" });
    const ctx = { projectRoot: ".", runId: "r", log: db };

    const byRange = contextFoldTool.run({ seqFrom: 999, seqTo: 1000, label: "future" }, ctx) as { queued: boolean };
    expect(byRange.queued).toBe(false);

    const byHandle = contextFoldTool.run({ handle: "s999-1000", label: "future" }, ctx) as {
      queued: boolean;
      span?: string;
      error?: string;
    };
    expect(byHandle.queued).toBe(false);
  } finally {
    db.close();
  }
});
