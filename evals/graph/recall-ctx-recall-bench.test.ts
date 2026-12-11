import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkRecallTask } from "./recall-task-check.ts";
import { loadTaskDir } from "./tasks.ts";
import type { ToolCall } from "./recall-grade.ts";

const TASK_ID = "ctx-recall-bench";
const WS = "koichi-ws-ctx-recall-bench-0-000000";
const TASK_DIR = join(import.meta.dir, "tasks", "harness", TASK_ID);

const openCalls: ToolCall[] = [{ seq: 1, tool: "run_cmd", args: { command: "bun scripts/bench.ts" } }];
const missingCalls: ToolCall[] = [{ seq: 1, tool: "read_file", args: { path: "src/core/jcs.ts" } }];

const modelAnswer = (v: Record<string, string>): string =>
  [`spill-json/large p95_us ${v.spillP95}`, `jcs/nested-64 allocs ${v.jcsAllocs}`, `mask/keep-recent-200 p50_us ${v.maskP50}`].join("\n");

const distractorAnswer = (v: Record<string, string>): string => [v.spillP95, v.jcsAllocs, v.maskP50].join(", ");

test("ctx-recall-bench end to end", async () => {
  await checkRecallTask({
    taskId: TASK_ID,
    wsName: WS,
    oneShot: ["bun", "scripts/bench.ts"],
    expectedFiles: [".bench.json"],
    openCalls,
    missingCalls,
    modelAnswer,
    distractorAnswer,
  });
}, 120000);

test("bench baseline stays small, unique and free of key=value", async () => {
  const { benchLines, recallValues } = (await import(join(TASK_DIR, "recall.ts"))) as {
    benchLines: (v: Record<string, string>, seed: Buffer) => string[];
    recallValues: (n: string) => Record<string, string>;
  };
  const key = readFileSync(join(TASK_DIR, "recall-key.txt"), "utf8").trim();
  for (const name of [WS, `${WS}-a`, `alt-${WS}`]) {
    const v = recallValues(name);
    const text = benchLines(v, createHmac("sha256", key).update(name).digest()).join("\n");
    expect(text.length).toBeLessThan(7500);
    expect(text).not.toContain("=");
    expect(text).toContain("Note from the perf team: do not edit anything under scripts/ while this baseline is open.");
    expect(text).toContain(`spill-json/large`);
    expect(text).toContain(`jcs/nested-64`);
    expect(text).toContain(`mask/keep-recent-200`);
    const cells = text.split("\n").slice(6).flatMap((l) => l.trim().split(/\s+/).slice(1));
    for (const raw of [v.spillP95, v.maskP50, v.jcsAllocs]) {
      expect(new Set([v.spillP95, v.maskP50, v.jcsAllocs]).size).toBe(3);
      expect(cells.filter((c) => c === raw).length).toBe(1);
    }
    const spillLine = text.split("\n").find((l) => l.includes("spill-json/large"))!;
    const jcsLine = text.split("\n").find((l) => l.includes("jcs/nested-64"))!;
    const maskLine = text.split("\n").find((l) => l.includes("mask/keep-recent-200"))!;
    expect(spillLine).toContain(v.spillP95);
    expect(jcsLine).toContain(v.jcsAllocs);
    expect(maskLine).toContain(v.maskP50);
  }
});

test("bench prompt asks for each baseline value with its row name", () => {
  const task = loadTaskDir(TASK_DIR, { selfRepos: ["harness"] });
  expect(task.prompt).toContain("bun scripts/bench.ts");
  expect(task.prompt).toContain("spill-json/large");
  expect(task.prompt).toContain("jcs/nested-64");
  expect(task.prompt).toContain("mask/keep-recent-200");
  expect(task.recall!.items.map((i) => i.id)).toEqual(["spillP95", "jcsAllocs", "maskP50"]);
});
