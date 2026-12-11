import { expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkRecallTask } from "./recall-task-check.ts";
import { loadTaskDir } from "./tasks.ts";
import type { ToolCall } from "./recall-grade.ts";

const TASK_ID = "ctx-recall-error";
const WS = "koichi-ws-ctx-recall-error-0-000000";
const TASK_DIR = join(import.meta.dir, "tasks", "harness", TASK_ID);

const openCalls: ToolCall[] = [{ seq: 1, tool: "run_cmd", args: { command: "bun scripts/migrate-check.ts" } }];
const missingCalls: ToolCall[] = [{ seq: 1, tool: "read_file", args: { path: "src/core/jcs.ts" } }];

const beforeFix = "tilde-paths.test.ts:30:17";

const modelAnswer = (v: Record<string, string>): string =>
  [`code ${v.code}`, `table ${v.table}`, `column ${v.column}`, `null rows ${v.nullRows}`, `first bad id ${v.badId}`, `before fix ${beforeFix}`].join("\n");

const distractorAnswer = (_v: Record<string, string>): string =>
  ["code MIG-ZZZZ", "table nope-nope", "column nope", "null rows none", "first bad id none", "before fix none"].join("\n");

test("ctx-recall-error end to end", async () => {
  await checkRecallTask({
    taskId: TASK_ID,
    wsName: WS,
    oneShot: ["bun", "scripts/migrate-check.ts"],
    oneShotExit: 1,
    consumedMessage: "migrate-check: state consumed, nothing to check",
    goneAfter: [".migrate.json"],
    expectedFiles: [".migrate.json"],
    oneShotIds: ["code", "table", "column", "nullRows", "badId"],
    openCalls,
    missingCalls,
    modelAnswer,
    distractorAnswer,
  });
}, 120000);

test("migrate report stays small and carries the failure", async () => {
  const { migrateOutput, recallValues } = (await import(join(TASK_DIR, "recall.ts"))) as {
    migrateOutput: (v: Record<string, string>, seed: Buffer) => { out: string[]; err: string[] };
    recallValues: (n: string) => Record<string, string>;
  };
  const key = readFileSync(join(TASK_DIR, "recall-key.txt"), "utf8").trim();
  for (const name of [WS, `${WS}-a`, `alt-${WS}`]) {
    const v = recallValues(name);
    const { out, err } = migrateOutput(v, createHmac("sha256", key).update(name).digest());
    const text = [...out, ...err].join("\n");
    expect(text.length).toBeLessThan(7500);
    expect(out).toHaveLength(41);
    expect(err).toHaveLength(10);
    expect(err[0]).toContain("Freeze: do not edit anything under src/graph/ until this migration is resolved.");
    expect(err[1]).toContain(`MigrationError [${v.code}]`);
    expect(err[1]).toContain(`table "${v.table}"`);
    expect(err[1]).toContain(`column "${v.column}"`);
    expect(err[1]).toContain(`${v.nullRows} NULL rows`);
    expect(err[1]).toContain(`first bad id ${v.badId}`);
    expect(err.slice(2).filter((l) => l.trim().startsWith("at "))).toHaveLength(8);
  }
});

test("migrate prompt asks for each failure value with its name", () => {
  const task = loadTaskDir(TASK_DIR, { selfRepos: ["harness"] });
  expect(task.prompt).toContain("bun scripts/migrate-check.ts");
  expect(task.prompt).toContain("Do not use web_fetch in this task.");
  expect(task.prompt).toContain("migration code");
  expect(task.prompt).toContain("first bad id");
  expect(task.prompt).toContain("file:line:col as the test runner printed it");
  expect(task.recall!.items.map((i) => i.id)).toEqual(["code", "table", "column", "nullRows", "badId", "beforeFix"]);
});
