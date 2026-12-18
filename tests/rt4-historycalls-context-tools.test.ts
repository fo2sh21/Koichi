// replay.ts turnMetrics counts history tool calls with a fixed SQL.
// The recall arm turns on context_list/context_expand/context_fold/context_file too; they are never counted.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fromGraph } from "../evals/context/report/rows.ts";
import { HISTORY_TOOL_NAMES } from "../src/context/fold/chain.ts";

test("historyCalls counts every history and context tool the recall arm adds", () => {
  const src = readFileSync(join(import.meta.dir, "..", "evals", "context", "replay.ts"), "utf8");
  const m = /historyCalls: one\("([^"]+(?:\\"[^"]*)*?)"\)/.exec(src);
  expect(m).not.toBeNull();
  const sql = m![1]!.replaceAll('\\"', '"');
  const db = new Database(":memory:");
  db.run("CREATE TABLE events (id INTEGER PRIMARY KEY, run_id TEXT, seq INTEGER, kind TEXT, payload TEXT)");
  let seq = 0;
  for (const tool of HISTORY_TOOL_NAMES) db.run("INSERT INTO events (run_id, seq, kind, payload) VALUES (?, ?, 'tool.result', ?)", ["r-t1", seq++, JSON.stringify({ tool, ok: true })]);
  const n = (db.query(sql).get("r-t1") as { n: number }).n;
  console.log(`tools: ${[...HISTORY_TOOL_NAMES].join(", ")}; counted ${n}`);
  expect(n).toBe(HISTORY_TOOL_NAMES.size);
});

test("fromGraph counts every history and context tool in historyCalls", () => {
  const byTool = Object.fromEntries([...HISTORY_TOOL_NAMES].map((t) => [t, 2]));
  const row = fromGraph({
    taskId: "t1", repo: "harness", arm: "recall", runIndex: 0, model: null, refQuestion: false, harnessCommit: "abc",
    exitCode: 0, timedOut: false, success: true, endedOnAsk: false, goldRecall: 1, edited: [], firstGoldTurn: 1,
    asks: 0, modelCalls: 5, toolCalls: 12, toolCallsByTool: { ...byTool, read_file: 4 }, tokensIn: 100, tokensCached: 0,
    tokensNew: 100, tokensOut: 10, costUsd: 0.01, wallTimeMs: 1000, doctorOk: true, sharedDirty: false, notes: [], startedAt: "2026-01-01T00:00:00Z",
  });
  expect(row.historyCalls).toBe(HISTORY_TOOL_NAMES.size * 2);
});
