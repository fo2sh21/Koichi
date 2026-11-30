import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRepoTasks, loadTaskDir, resolveTestCmd } from "./tasks.ts";

const GRAPH = import.meta.dir;
const FIX = join(GRAPH, "tests-fixtures", "fix-tiny");
const Q = join(GRAPH, "tests-fixtures", "question-tiny");

test("valid fix fixture loads", () => {
  const t = loadTaskDir(FIX, { selfRepos: ["harness"] });
  expect(t.id).toBe("fix-tiny");
  expect(t.kind).toBe("fix");
  expect(t.test?.cmd.length).toBeGreaterThan(0);
  expect(t.answer).toBeUndefined();
});

test("valid question fixture loads", () => {
  const t = loadTaskDir(Q, { selfRepos: ["harness"] });
  expect(t.kind).toBe("question");
  expect(t.test).toBeUndefined();
  expect(t.answer?.mustInclude).toEqual(["tasks.ts", "loadTaskDir"]);
});

function badCase(id: string, mutate: (raw: Record<string, unknown>) => void, field: string): void {
  const base = JSON.parse(JSON.stringify(requireTask(FIX))) as Record<string, unknown>;
  mutate(base);
  const dir = mkdtempSync(join(tmpdir(), "task-bad-"));
  const taskDir = join(dir, id);
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(join(taskDir, "task.json"), JSON.stringify(base));
  let err = "";
  try {
    loadTaskDir(taskDir, { selfRepos: ["harness"] });
  } catch (e) {
    err = String(e);
  }
  expect(err).toContain(field);
}

function requireTask(dir: string): unknown {
  return JSON.parse(readFileSync(join(dir, "task.json"), "utf8") as string);
}

test.each([
  ["id", "id"],
  ["repo", "repo"],
  ["kind", "kind"],
  ["prompt", "prompt"],
  ["refQuestion", "refQuestion"],
  ["gold", "gold"],
  ["timeoutSec", "timeoutSec"],
])("missing %s names the field", (field) => {
  badCase("fix-tiny", (raw) => {
    delete raw[field];
  }, `"${field}"`);
});

test("missing test on fix names the field", () => {
  badCase("fix-tiny", (raw) => {
    delete raw["test"];
  }, `"test"`);
});

test("missing answer on question names the field", () => {
  const base = JSON.parse(JSON.stringify(requireTask(Q))) as Record<string, unknown>;
  delete base["answer"];
  const dir = mkdtempSync(join(tmpdir(), "task-bad-"));
  const taskDir = join(dir, "question-tiny");
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(join(taskDir, "task.json"), JSON.stringify(base));
  expect(() => loadTaskDir(taskDir, { selfRepos: ["harness"] })).toThrow('"answer"');
});

test("missing commit on self repo names the field", () => {
  badCase("fix-tiny", (raw) => {
    delete raw["commit"];
  }, `"commit"`);
});

test("directory name must equal id", () => {
  expect(() => loadTaskDir(FIX, { selfRepos: [] })).not.toThrow();
  const dir = mkdtempSync(join(tmpdir(), "task-bad-"));
  const taskDir = join(dir, "other");
  mkdirSync(taskDir, { recursive: true });
  writeFileSync(join(taskDir, "task.json"), JSON.stringify(requireTask(FIX)));
  expect(() => loadTaskDir(taskDir)).toThrow("other");
});

test("resolveTestCmd replaces {{ws}}", () => {
  expect(resolveTestCmd(["echo", "{{ws}}/x"], "/w")).toEqual(["echo", "/w/x"]);
});

test("resolveTestCmd maps windows venv python when present", () => {
  const ws = mkdtempSync(join(tmpdir(), "ws-py-"));
  mkdirSync(join(ws, ".venv", "Scripts"), { recursive: true });
  writeFileSync(join(ws, ".venv", "Scripts", "python.exe"), "x");
  expect(resolveTestCmd([".venv/bin/python", "-m", "pytest"], ws)[0]).toBe(join(ws, ".venv", "Scripts", "python.exe"));
  expect(resolveTestCmd([".venv/bin/python"], tmpdir())[0]).toBe(".venv/bin/python");
});

test("loadRepoTasks reads tasks/<repo>/<id>", () => {
  const root = mkdtempSync(join(tmpdir(), "graph-root-"));
  writeFileSync(join(root, "repos.json"), JSON.stringify({ r1: { url: "x", commit: "c" } }));
  const td = join(root, "tasks", "r1", "t1");
  mkdirSync(td, { recursive: true });
  writeFileSync(
    join(td, "task.json"),
    JSON.stringify({ id: "t1", repo: "r1", kind: "fix", prompt: "p", refQuestion: false, gold: { files: ["a"] }, test: { cmd: ["x"], timeoutSec: 1 }, timeoutSec: 5 }),
  );
  const tasks = loadRepoTasks(root);
  expect(tasks.map((t) => t.id)).toEqual(["t1"]);
});
