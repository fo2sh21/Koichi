import { expect, test } from "bun:test";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";
import { contextListTool } from "../src/tools/context.ts";
import { historyExpandTool, historyFindTool } from "../src/tools/history.ts";

test("grepWindows counts separator length against its cap", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const seq = appendEvent(db, "r", "tool.result", { tool: "run_cmd", ok: true, output: { stdout: "a".repeat(2500) } }, { actor: "kernel" }).seq;
    const ctx = { projectRoot: ".", runId: "r", log: db };

    const out = historyExpandTool.run({ seq, grep: "a" }, ctx) as { content: string };
    expect(out.content.length).toBeLessThanOrEqual(6_000);
  } finally {
    db.close();
  }
});

test("history_find caps rendered todo items", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    const items = Array.from({ length: 400 }, (_, i) => ({ status: "pending", content: `task-${i}-${"x".repeat(50)}` }));
    appendEvent(db, "r", "tool.proposed", { tool: "todo", args: { items } }, { actor: "model" });
    const ctx = { projectRoot: ".", runId: "r", log: db };

    const out = historyFindTool.run({ kind: "todo", limit: 1 }, ctx) as { matches: string[] };
    expect(out.matches).toHaveLength(1);
    expect(out.matches[0]!.length).toBeLessThanOrEqual(6_000);
    expect(out.matches[0]).toContain("(+390 more)");
  } finally {
    db.close();
  }
});

test("context_list enforces limit on merged groups", () => {
  const db = openLog(":memory:");
  try {
    startRun(db, "r");
    for (let i = 0; i < 600; i++) {
      const prop = appendEvent(db, "r", "tool.proposed", { tool: "run_cmd", args: { command: `cmd-${i}-${"z".repeat(40)}` } }, { actor: "model" });
      appendEvent(db, "r", "tool.result", { tool: "run_cmd", proposalId: prop.id, ok: true, output: { exitCode: 0, stdout: "ok" } }, { actor: "kernel" });
    }
    const ctx = { projectRoot: ".", runId: "r", log: db };
    const out = contextListTool.run({ kind: "folds", limit: 1 }, ctx) as { folds?: string[]; merged?: string[] };
    expect(out.folds).toHaveLength(1);
    expect((out.merged ?? []).length).toBeLessThanOrEqual(1);
  } finally {
    db.close();
  }
});
