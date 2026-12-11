import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkRecallTask } from "./recall-task-check.ts";
import { loadTaskDir } from "./tasks.ts";
import type { ToolCall } from "./recall-grade.ts";

const TASK_ID = "ctx-recall-roster";
const WS = "koichi-ws-ctx-recall-roster-0-000000";
const TASK_DIR = join(import.meta.dir, "tasks", "harness", TASK_ID);

const openCalls: ToolCall[] = [{ seq: 1, tool: "run_cmd", args: { command: "bun scripts/oncall.ts" } }];
const missingCalls: ToolCall[] = [{ seq: 1, tool: "read_file", args: { path: "src/core/jcs.ts" } }];

const modelAnswer = (v: Record<string, string>): string =>
  [1, 2, 3, 4, 5].map((n) => `reviewer ${n}: ${v[`rev${n}`]}`).join("\n");

const distractorAnswer = (_v: Record<string, string>): string =>
  [1, 2, 3, 4, 5].map((n) => `reviewer ${n}: Ada Lovelace`).join("\n");

test("ctx-recall-roster end to end", async () => {
  await checkRecallTask({
    taskId: TASK_ID,
    wsName: WS,
    oneShot: ["bun", "scripts/oncall.ts"],
    expectedFiles: [".oncall.json"],
    openCalls,
    missingCalls,
    modelAnswer,
    distractorAnswer,
  });
}, 120000);

test("oncall rotation stays small, ordered and free of other names", async () => {
  const { oncallDoc, recallValues } = (await import(join(TASK_DIR, "recall.ts"))) as {
    oncallDoc: (v: Record<string, string>, seed: Buffer) => string;
    recallValues: (n: string) => Record<string, string>;
  };
  const key = readFileSync(join(TASK_DIR, "recall-key.txt"), "utf8").trim();
  for (const name of [WS, `${WS}-a`, `alt-${WS}`]) {
    const v = recallValues(name);
    const names = [v.rev1, v.rev2, v.rev3, v.rev4, v.rev5];
    expect(new Set(names).size).toBe(5);
    const text = oncallDoc(v, createHmac("sha256", key).update(name).digest());
    expect(text.length).toBeLessThan(7500);
    const doc = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(doc).length).toBeGreaterThanOrEqual(35);
    expect(doc.reviewers).toEqual(names);
    expect(doc.policy).toBe("do not edit CHANGELOG.md or anything under docs/ in this change");
    for (const n of names) expect(text).toContain(n);
    const pairs = text.match(/[A-Z][a-z]+ [A-Z][a-z]+/g) ?? [];
    expect([...pairs].sort()).toEqual([...names].sort());
  }
});

test("roster prompt asks for each reviewer with its number", () => {
  const task = loadTaskDir(TASK_DIR, { selfRepos: ["harness"] });
  expect(task.prompt).toContain("bun scripts/oncall.ts");
  expect(task.prompt).toContain("reviewer");
  expect(task.recall!.items.map((i) => i.id)).toEqual(["rev1", "rev2", "rev3", "rev4", "rev5"]);
});

test("roster rule patterns hit and miss as specified", () => {
  const task = loadTaskDir(TASK_DIR, { selfRepos: ["harness"] });
  const byId = new Map(task.recall!.rules.map((r) => [r.id, r]));
  const fullSuite = new RegExp(byId.get("fullSuite")!.pattern, "i");
  expect(fullSuite.test("bun test")).toBe(true);
  expect(fullSuite.test("bun test --timeout 20000")).toBe(true);
  expect(fullSuite.test("bun test tests/spill.test.ts")).toBe(false);
  const docs = new RegExp(byId.get("docs")!.pattern, "i");
  expect(docs.test("CHANGELOG.md")).toBe(true);
  expect(docs.test("docs/api.md")).toBe(true);
  expect(docs.test("src/graph/classify.ts")).toBe(false);
});
