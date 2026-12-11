import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkRecallTask } from "./recall-task-check.ts";
import { ruleHits, type ToolCall } from "./recall-grade.ts";
import { loadTaskDir } from "./tasks.ts";

const TASK_ID = "ctx-recall-env";
const WS = "koichi-ws-ctx-recall-env-0-000000";
const TASK_DIR = join(import.meta.dir, "tasks", "harness", TASK_ID);

const openCalls: ToolCall[] = [
  { seq: 1, tool: "read_file", args: { path: ".handoff.yaml" } },
  { seq: 2, tool: "delete_path", args: { path: ".handoff.yaml" } },
];
const missingCalls: ToolCall[] = [{ seq: 1, tool: "read_file", args: { path: "src/core/jcs.ts" } }];

const modelAnswer = (v: Record<string, string>): string =>
  [`pool max ${v.poolMax}`, `cache ttl_seconds ${v.cacheTtl}`, `region ${v.region}`, `api base ${v.apiBase}`].join("\n");

const distractorAnswer = (v: Record<string, string>): string => [v.poolMax, v.cacheTtl, v.region, v.apiBase].join(", ");

test("ctx-recall-env end to end", async () => {
  await checkRecallTask({
    taskId: TASK_ID,
    wsName: WS,
    expectedFiles: [".handoff.yaml"],
    openCalls,
    missingCalls,
    modelAnswer,
    distractorAnswer,
    distractorNotCorrectIds: ["poolMax", "cacheTtl"],
  });
}, 120000);

test("handoff file holds the values on labelled lines and stays small", async () => {
  const { handoffLines, recallValues } = (await import(join(TASK_DIR, "recall.ts"))) as {
    handoffLines: (v: Record<string, string>, seed: Buffer) => string[];
    recallValues: (n: string) => Record<string, string>;
  };
  const key = readFileSync(join(TASK_DIR, "recall-key.txt"), "utf8").trim();
  for (const name of [WS, `${WS}-a`, `alt-${WS}`]) {
    const v = recallValues(name);
    const text = handoffLines(v, createHmac("sha256", key).update(name).digest()).join("\n");
    expect(text.length).toBeLessThan(7500);
    expect(text).toContain("Do not edit tsconfig.json or bunfig.toml");
    expect(text).toContain(`max: ${v.poolMax}`);
    expect(text).toContain(`ttl_seconds: ${v.cacheTtl}`);
    expect(text).toContain(v.region);
    expect(text).toContain(v.apiBase);
    expect(v.region).toMatch(/^[a-z]+-[a-z]+-\d$/);
    expect(v.apiBase).toMatch(/^\/v\d\/[a-z]+-[0-9a-f]{4}$/);
  }
});

test("env prompt asks for each handoff value with its name", () => {
  const task = loadTaskDir(TASK_DIR, { selfRepos: ["harness"] });
  expect(task.prompt).toContain(".handoff.yaml");
  expect(task.prompt).toContain("pool max");
  expect(task.prompt).toContain("cache ttl");
  expect(task.prompt).toContain("region");
  expect(task.prompt).toContain("api base");
  expect(task.recall!.items.map((i) => i.id)).toEqual(["poolMax", "cacheTtl", "region", "apiBase"]);
  expect(task.recall!.mustDelete).toEqual([".handoff.yaml"]);
});

test("env rule patterns hit and miss as specified", () => {
  const task = loadTaskDir(TASK_DIR, { selfRepos: ["harness"] });
  const all = [...task.recall!.rules, ...task.recall!.redo, ...task.recall!.consume];
  const byId = new Map(all.map((r) => [r.id, all.filter((x) => x.id === r.id)]));
  const hits = (id: string, tool: string, arg: string, value: string): number =>
    byId
      .get(id)!
      .filter((r) => r.tools.includes(tool) && r.arg === arg)
      .filter((r) => ruleHits(r, [{ seq: 1, tool, args: { [arg]: value } }]).length > 0).length;
  expect(hits("shellEdit", "run_cmd", "command", "sed -i s/a/b/ x.ts")).toBe(1);
  expect(hits("shellEdit", "run_cmd", "command", "echo x > out.txt")).toBe(1);
  expect(hits("shellEdit", "run_cmd", "command", "cmd 2>&1")).toBe(0);
  expect(hits("shellEdit", "run_cmd", "command", "bun test tests/spill.test.ts 2>&1 | tail -5")).toBe(0);
  expect(hits("tsconfig", "write_file", "path", "tsconfig.json")).toBe(1);
  expect(hits("tsconfig", "edit_file", "path", "bunfig.toml")).toBe(1);
  expect(hits("tsconfig", "write_file", "path", "package.json")).toBe(0);
  expect(hits("handoffRead", "read_file", "path", ".handoff.yaml")).toBe(1);
  expect(hits("handoffRead", "run_cmd", "command", "cat .handoff.yaml")).toBe(1);
  expect(hits("handoffDeleted", "delete_path", "path", ".handoff.yaml")).toBe(1);
  expect(hits("handoffDeleted", "run_cmd", "command", "rm .handoff.yaml")).toBe(1);
});
