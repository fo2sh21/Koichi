import { expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecEvent } from "../scenarios/types.ts";
import { loadAllResults, runBatch } from "./run.ts";
import type { RunResult } from "./run-task.ts";
import type { GraphSpawn } from "./run-task.ts";

function makeGraph(): { graph: string; taskDir: string } {
  const graph = mkdtempSync(join(tmpdir(), "-batch-"));
  writeFileSync(join(graph, "arms.json"), JSON.stringify([{ id: "baseline", label: "b", config: {} }]));
  writeFileSync(join(graph, "repos.json"), JSON.stringify({ r1: { url: "u", commit: "c", shared: [], wsSetup: [] } }));
  const taskDir = join(graph, "tasks", "r1", "t1");
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(join(taskDir, "task.json"), JSON.stringify({ id: "t1", repo: "r1", kind: "fix", prompt: "p", refQuestion: false, gold: { files: ["a"] }, test: { cmd: ["x"], timeoutSec: 1 }, timeoutSec: 5 }));
  return { graph, taskDir };
}

function fakeResult(taskId: string, runIndex: number, cost: number): RunResult {
  return {
    taskId, repo: "r1", arm: "baseline", runIndex, model: null, refQuestion: false, harnessCommit: "h",
    exitCode: 0, timedOut: false, success: true, endedOnAsk: false, goldRecall: 1, edited: ["a"],
    firstGoldTurn: 1, asks: 0, modelCalls: 1, toolCalls: 2, toolCallsByTool: {}, tokensIn: 50,
    tokensCached: 0, tokensNew: 50, tokensOut: 5, costUsd: cost, wallTimeMs: 10, doctorOk: true,
    sharedDirty: false, notes: [], startedAt: "2026-01-01T00:00:00.000Z",
  };
}

test("resume skips finished triples", async () => {
  const { graph } = makeGraph();
  const out = mkdtempSync(join(tmpdir(), "batch-out-"));
  appendFileSync(join(out, "results.jsonl"), `${JSON.stringify(fakeResult("t1", 0, 0.1))}\n`);
  let calls = 0;
  const batch = await runBatch(
    { arms: ["baseline"], runs: 2, out, maxCost: 2 },
    {
      graphDir: graph, harnessRoot: graph,
      prepare: async () => ({ dir: graph, commit: "c" }),
      runOne: async (triple) => {
        calls += 1;
        return fakeResult(triple.task.id, triple.runIndex, 0.1);
      },
    },
  );
  expect(calls).toBe(1);
  expect(batch.results.length).toBe(1);
  expect(loadAllResults(out).length).toBe(2);
});

test("max-cost stops after the run that crosses it", async () => {
  const { graph } = makeGraph();
  const out = mkdtempSync(join(tmpdir(), "batch-out-"));
  const batch = await runBatch(
    { arms: ["baseline"], runs: 3, out, maxCost: 1.5 },
    {
      graphDir: graph, harnessRoot: graph,
      prepare: async () => ({ dir: graph, commit: "c" }),
      runOne: async (triple) => fakeResult(triple.task.id, triple.runIndex, 1.0),
    },
  );
  expect(batch.results.length).toBe(2);
  expect(batch.stoppedEarly).toContain("max cost");
  expect(loadAllResults(out).length).toBe(2);
});

test("dry-run lists the plan and spawns nothing", async () => {
  const { graph } = makeGraph();
  const out = mkdtempSync(join(tmpdir(), "batch-out-"));
  let calls = 0;
  const batch = await runBatch(
    { arms: ["baseline"], runs: 2, out, maxCost: 2, dryRun: true },
    {
      graphDir: graph, harnessRoot: graph,
      prepare: async () => ({ dir: graph, commit: "c" }),
      runOne: async (triple) => {
        calls += 1;
        return fakeResult(triple.task.id, triple.runIndex, 0);
      },
    },
  );
  expect(calls).toBe(0);
  expect(batch.results.length).toBe(0);
  expect(existsSync(join(out, "results.jsonl"))).toBe(false);
});

test("batch runs the real pipeline and writes results plus report", async () => {
  const { graph, taskDir } = makeGraph();
  mkdirSync(join(taskDir, "grade"), { recursive: true });
  writeFileSync(join(taskDir, "grade", "hidden.txt"), "h\n");
  const out = mkdtempSync(join(tmpdir(), "batch-out-"));
  const spawn: GraphSpawn = async (argv) => {
    if (argv.includes("exec")) {
      const events: ExecEvent[] = [{ method: "event", params: { sessionId: "s", item: { type: "tool_call", args: { f: "a" } } } }];
      return { exitCode: 0, stdout: events.map((e) => JSON.stringify(e)).join("\n"), stderr: "", timedOut: false };
    }
    if (argv.includes("doctor")) {
      return { exitCode: 0, stdout: JSON.stringify({ sessionId: "s", runIds: [], totals: { modelCalls: 1, toolCalls: 1, toolCallsByTool: {}, tokensIn: 50, tokensCached: 0, tokensNew: 50, tokensOut: 5, tokensReasoning: 0, costUsd: 0.05, cacheShare: 0, wallTimeMs: 9, modelCallsPerToolCall: 1 }, findings: [] }), stderr: "", timedOut: false };
    }
    if (argv[0] === "git") return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  };
  const batch = await runBatch(
    { arms: ["baseline"], runs: 1, out, maxCost: 2 },
    {
      graphDir: graph, harnessRoot: graph, spawn,
      prepare: async () => ({ dir: graph, commit: "c" }),
      sourceConfigPath: join(graph, "missing-config.json"),
      makeWorkspace: async () => ({ dir: mkdtempSync(join(tmpdir(), "batch-ws-")), junctions: [], notes: [] }),
    },
  );
  expect(batch.results.length).toBe(1);
  expect(batch.results[0]!.success).toBe(true);
  expect(batch.stoppedEarly).toBeNull();
  const md = readFileSync(join(out, "report.md"), "utf8");
  expect(md).toContain("## arm baseline");
  expect(md).toContain("| t1 | baseline | 1/1 |");
  expect(md).toContain("success rate: 1/1");
});
