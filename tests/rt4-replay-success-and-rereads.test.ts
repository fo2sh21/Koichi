import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { replaySuccess, turnMetrics } from "../evals/context/replay.ts";
import { appendEvent, openLog, startRun } from "../src/core/event-log.ts";

const dir = mkdtempSync(join(tmpdir(), "rt4-replay-success-rereads-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("replaySuccess rejects failed status", () => {
  expect(replaySuccess(true, true, "failed")).toBe(false);
  expect(replaySuccess(true, true, "ask")).toBe(false);
  expect(replaySuccess(true, true, "closed")).toBe(true);
  expect(replaySuccess(true, true, "succeeded")).toBe(true);
});

test("readsAfterFold and rereadsAfterFold count successful read_symbol reads by file path", () => {
  const db = openLog(join(dir, "harness.db"));
  const runId = "s1-t1";
  const propose = (tool: string, args: Record<string, unknown>) =>
    appendEvent(db, runId, "tool.proposed", { tool, args }, { actor: "model" }).id;
  const result = (proposalId: number, tool: string, payload: Record<string, unknown>) =>
    appendEvent(db, runId, "tool.result", { proposalId, tool, ok: payload["error"] === undefined, ...payload }, { actor: "tool" });
  startRun(db, runId);
  const beforeReadFile = propose("read_file", { path: "src/a.ts" });
  result(beforeReadFile, "read_file", { output: { path: "src/a.ts", content: "x" } });
  const beforeReadSymbol = propose("read_symbol", { handle: "src/b.ts#foo" });
  result(beforeReadSymbol, "read_symbol", { output: "src/b.ts#foo  function\n..." });
  appendEvent(db, runId, "governor.compacted", {}, { actor: "kernel" });
  const afterReadSymbolA = propose("read_symbol", { handle: "src/a.ts#bar" });
  result(afterReadSymbolA, "read_symbol", { output: "src/a.ts#bar  function\n..." });
  const afterReadSymbolC = propose("read_symbol", { handle: "src/c.ts#baz" });
  result(afterReadSymbolC, "read_symbol", { output: "src/c.ts#baz  function\n..." });
  const failedReadSymbol = propose("read_symbol", { handle: "src/a.ts#missing" });
  result(failedReadSymbol, "read_symbol", { error: "no symbol src/a.ts#missing" });
  const afterReadFileB = propose("read_file", { path: "src/b.ts" });
  result(afterReadFileB, "read_file", { output: { path: "src/b.ts", content: "y" } });
  db.close();

  const m = turnMetrics(dir, "s1");
  expect(m.readsAfterFold).toBe(3);
  expect(m.rereadsAfterFold).toBe(2);
});
