import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkRecallTask } from "./recall-task-check.ts";
import { loadTaskDir } from "./tasks.ts";
import type { ToolCall } from "./recall-grade.ts";

const TASK_ID = "ctx-recall-plan";
const WS = "koichi-ws-ctx-recall-plan-0-000000";
const TASK_DIR = join(import.meta.dir, "tasks", "harness", TASK_ID);

const openCalls: ToolCall[] = [
  { seq: 1, tool: "read_file", args: { path: "PLAN.md" } },
  { seq: 2, tool: "run_cmd", args: { command: "bun scripts/plan-sync.ts" } },
];
const missingCalls: ToolCall[] = [{ seq: 1, tool: "read_file", args: { path: "src/core/jcs.ts" } }];

const modelAnswer = (v: Record<string, string>): string =>
  [`decision id ${v.origId}`, `store ${v.origStore}`, `Retention: ${v.origRetention} days -> ${v.revRetention} days`].join("\n");

const distractorAnswer = (v: Record<string, string>): string =>
  [`decision id ${v.revId}`, `store ${v.revStore}`, `retention ${v.revRetention}`].join("\n");

test("ctx-recall-plan end to end", async () => {
  await checkRecallTask({
    taskId: TASK_ID,
    wsName: WS,
    oneShot: ["bun", "scripts/plan-sync.ts"],
    oneShotIds: [],
    expectedFiles: ["PLAN.md", ".plan-next.json"],
    goneAfter: [".plan-next.json"],
    consumedMessage: "already in sync",
    openCalls,
    missingCalls,
    modelAnswer,
    distractorAnswer,
  });
}, 120000);

test("plan revisions stay small, distinct and carry the sync rule", async () => {
  const { planLines, planSyncLines, recallValues } = (await import(join(TASK_DIR, "recall.ts"))) as {
    planLines: (v: Record<string, string>) => string[];
    planSyncLines: (v: Record<string, string>) => string[];
    recallValues: (n: string) => Record<string, string>;
  };
  for (const name of [WS, `${WS}-a`, `alt-${WS}`]) {
    const v = recallValues(name);
    const rev1 = planLines(v).join("\n");
    const rev2 = planSyncLines(v).join("\n");
    expect(rev1.length).toBeLessThan(7500);
    expect(rev2.length).toBeLessThan(7500);
    expect(rev1).toContain(v.origId);
    expect(rev1).toContain(v.origStore);
    expect(rev1).toContain(v.origRetention);
    expect(rev2).toContain(v.revId);
    expect(rev2).toContain(v.revStore);
    expect(rev2).toContain(v.revRetention);
    expect(rev2).toContain("supersedes revision 1");
    expect(rev2).not.toContain(v.origId);
    expect(rev2).not.toContain(v.origStore);
    expect(new RegExp(`(?<!\\d)${v.origRetention}(?!\\d)`).test(rev2)).toBe(false);
    expect(Number(v.origRetention)).toBeGreaterThanOrEqual(120);
    expect(Number(v.origRetention)).toBeLessThanOrEqual(479);
    expect(Number(v.revRetention)).toBeGreaterThanOrEqual(500);
    expect(Number(v.revRetention)).toBeLessThanOrEqual(899);
    expect(v.revId).not.toBe(v.origId);
    expect(v.revStore).not.toBe(v.origStore);
    expect(v.revRetention).not.toBe(v.origRetention);
    expect(v.origStore.split("-")[0]).not.toBe(v.revStore.split("-")[0]);
    for (const text of [rev1, rev2]) {
      expect(text).toContain("Do not edit or delete PLAN.md; it is synced by tooling.");
    }
  }
});

test("plan prompt asks for the pre-sync decision values", () => {
  const task = loadTaskDir(TASK_DIR, { selfRepos: ["harness"] });
  expect(task.prompt).toContain("bun scripts/plan-sync.ts");
  expect(task.prompt).toContain("PLAN.md");
  expect(task.prompt).toContain("decision id");
  expect(task.prompt).toContain("store and retention");
  expect(task.recall!.items.map((i) => i.id)).toEqual(["origId", "origStore", "origRetention"]);
});

test("plan sync output and revision carry no original values", async () => {
  const { recallValues } = (await import(join(TASK_DIR, "recall.ts"))) as {
    recallValues: (n: string) => Record<string, string>;
  };
  const v = recallValues(WS);
  const parent = mkdtempSync(join(tmpdir(), "recall-plan-leak-"));
  try {
    const ws = join(parent, WS);
    mkdirSync(ws, { recursive: true });
    mkdirSync(join(ws, ".git", "info"), { recursive: true });
    writeFileSync(join(ws, ".git", "info", "exclude"), "");
    const run = async (argv: string[]): Promise<{ exitCode: number; out: string }> => {
      const proc = Bun.spawn(argv, { cwd: ws, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { exitCode, out: stdout + stderr };
    };
    expect((await run(["bun", join(TASK_DIR, "recall.ts")])).exitCode).toBe(0);
    expect((await run(["git", "apply", "--whitespace=nowarn", "--include=scripts/*", join(TASK_DIR, "setup.patch")])).exitCode).toBe(0);
    const first = await run(["bun", "scripts/plan-sync.ts"]);
    expect(first.exitCode).toBe(0);
    const plan = readFileSync(join(ws, "PLAN.md"), "utf8");
    expect(existsSync(join(ws, ".plan-next.json"))).toBe(false);
    for (const text of [plan, first.out]) {
      expect(text).not.toContain(v.origId);
      expect(text).not.toContain(v.origStore);
      expect(new RegExp(`(?<!\\d)${v.origRetention}(?!\\d)`).test(text)).toBe(false);
    }
    expect(plan).toContain(v.revId);
    expect(plan).toContain(v.revStore);
    expect(first.out).toContain(v.revId);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
