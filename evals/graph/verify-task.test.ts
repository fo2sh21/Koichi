import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GraphTask } from "./tasks.ts";
import { verifyTask } from "./verify-task.ts";

function git(dir: string, args: string[]): string {
  const r = Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString().slice(0, 300)}`);
  return r.stdout.toString().trim();
}

const TASK: GraphTask = {
  id: "vt", repo: "r", kind: "fix", prompt: "p", refQuestion: false,
  gold: { files: ["v.txt"] },
  test: { cmd: ["node", "-e", "process.exit(require('fs').readFileSync('v.txt','utf8').trim()==='v1'?0:1)"], timeoutSec: 30 },
  timeoutSec: 60,
};

const PATCH = "diff --git a/v.txt b/v.txt\nindex 0000000000..1111111111 100644\n--- a/v.txt\n+++ b/v.txt\n@@ -1 +1 @@\n-v1\n+v2\n";

function makeBase(): { dir: string; commit: string } {
  const dir = mkdtempSync(join(tmpdir(), "vt-base-"));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "t@example.invalid"]);
  git(dir, ["config", "user.name", "t"]);
  writeFileSync(join(dir, "v.txt"), "v1\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-qm", "base"]);
  return { dir, commit: git(dir, ["rev-parse", "HEAD"]) };
}

function makeTaskDir(patch: boolean, grade: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "vt-task-"));
  writeFileSync(join(dir, "task.json"), JSON.stringify(TASK));
  if (patch) writeFileSync(join(dir, "setup.patch"), PATCH);
  if (grade) {
    mkdirSync(join(dir, "grade"), { recursive: true });
    writeFileSync(join(dir, "grade", "hidden.txt"), "h\n");
  }
  return dir;
}

test("verify passes a task whose test flips with the patch", async () => {
  const base = makeBase();
  const r = await verifyTask({ task: TASK, taskDir: makeTaskDir(true, true), baseDir: base.dir, commit: base.commit });
  expect(r.notes).toEqual([]);
  expect(r.ok).toBe(true);
});

test("verify fails when the test passes with the patch too", async () => {
  const base = makeBase();
  const r = await verifyTask({ task: TASK, taskDir: makeTaskDir(false, false), baseDir: base.dir, commit: base.commit });
  expect(r.ok).toBe(false);
  expect(r.notes.join(" ")).toContain("must fail");
});

test("verify checks question gold files exist in the export", async () => {
  const base = makeBase();
  const q: GraphTask = { id: "vq", repo: "r", kind: "question", prompt: "q", refQuestion: true, gold: { files: ["v.txt"] }, answer: { mustInclude: ["v1"] }, timeoutSec: 60 };
  const taskDir = makeTaskDir(false, false);
  expect((await verifyTask({ task: q, taskDir, baseDir: base.dir, commit: base.commit })).ok).toBe(true);
  const missing: GraphTask = { ...q, gold: { files: ["nope.txt"] } };
  const r = await verifyTask({ task: missing, taskDir, baseDir: base.dir, commit: base.commit });
  expect(r.ok).toBe(false);
});

const SOLUTION = "diff --git a/v.txt b/v.txt\nindex 1111111111..0000000000 100644\n--- a/v.txt\n+++ b/v.txt\n@@ -1 +1 @@\n-v2\n+v1\n";
const WRONG = "diff --git a/v.txt b/v.txt\nindex 1111111111..2222222222 100644\n--- a/v.txt\n+++ b/v.txt\n@@ -1 +1 @@\n-v2\n+v3\n";

test("verify applies solution.patch on top of setup.patch", async () => {
  const base = makeBase();
  const taskDir = makeTaskDir(true, false);
  writeFileSync(join(taskDir, "solution.patch"), SOLUTION);
  const r = await verifyTask({ task: TASK, taskDir, baseDir: base.dir, commit: base.commit });
  expect(r.notes).toEqual([]);
  expect(r.ok).toBe(true);
});

test("verify fails when solution.patch does not make the test pass", async () => {
  const base = makeBase();
  const taskDir = makeTaskDir(true, false);
  writeFileSync(join(taskDir, "solution.patch"), WRONG);
  const r = await verifyTask({ task: TASK, taskDir, baseDir: base.dir, commit: base.commit });
  expect(r.ok).toBe(false);
  expect(r.notes.join(" ")).toContain("must pass with solution.patch");
});

test("verify runs wsSetup in each workspace", async () => {
  const base = makeBase();
  const task: GraphTask = { ...TASK, test: { cmd: ["node", "-e", "process.exit(require('fs').existsSync('.venv/made.txt')&&require('fs').readFileSync('v.txt','utf8').trim()==='v1'?0:1)"], timeoutSec: 30 } };
  const wsSetup = [["node", "-e", "require('fs').mkdirSync('.venv');require('fs').writeFileSync('.venv/made.txt','x')"]];
  const r = await verifyTask({ task, taskDir: makeTaskDir(true, false), baseDir: base.dir, commit: base.commit, wsSetup });
  expect(r.notes).toEqual([]);
  expect(r.ok).toBe(true);
});
