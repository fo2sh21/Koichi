import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { turnMetrics } from "../evals/context/replay.ts";
import { render } from "../evals/context/report/render.ts";
import { fromReplay, normalize } from "../evals/context/report/rows.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";

const dir = mkdtempSync(join(tmpdir(), "rt4-summary-tokens-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("tokensIn and modelCalls count summary calls; historyCalls counts context tools", () => {
  const db = openLog(join(dir, "harness.db"));
  const runId = "s1-t1";
  startRun(db, runId);
  appendEvent(db, runId, "model.turn", { estimatedCostUsd: 0.01 }, { actor: "model", tokensIn: 100 });
  appendEvent(db, runId, "model.turn", { estimatedCostUsd: 0.02 }, { actor: "model", tokensIn: 200 });
  appendEvent(db, runId, "model.response", { purpose: "summary" }, { actor: "kernel", tokensIn: 50, costUsd: 0.005 });
  appendEvent(db, runId, "model.response", {}, { actor: "kernel", tokensIn: 999 });
  appendEvent(db, runId, "tool.result", { tool: "context_list" }, { actor: "kernel" });
  appendEvent(db, runId, "tool.result", { tool: "history_find" }, { actor: "kernel" });
  appendEvent(db, runId, "tool.result", { tool: "read_file" }, { actor: "kernel" });
  db.close();

  const m = turnMetrics(dir, "s1");
  expect(m).toMatchObject({ modelCalls: 3, summaryCalls: 1, tokensIn: 350, summaryTokensIn: 50, toolCalls: 3, historyCalls: 2 });
  expect(m.costUsd).toBeCloseTo(0.035, 6);

  const row = fromReplay({ tag: "t", turnRunId: runId, arm: "fold", rep: 0, success: true, ...m });
  expect(row).toMatchObject({ tokensIn: 350, modelCalls: 3, summaryCalls: 1, summaryTokensIn: 50 });
  const report = render(normalize([{ tag: "t", turnRunId: runId, arm: "fold", rep: 0, checkpointSeq: 1, success: true, ...m }]));
  expect(report).toContain("summary calls");
  expect(report).toContain("summary tokens in");
});
