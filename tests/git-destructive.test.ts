import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { gitDestroysWork } from "../src/tools/run_cmd/git-destructive.ts";
import { parseCommand } from "../src/tools/run_cmd/parse.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "lma-git-destroy-")));
writeFileSync(join(root, "a.txt"), "x");
afterAll(() => rmSync(root, { recursive: true, force: true }));

function argv(command: string): string[] {
  const p = parseCommand(command);
  if (!p.ok) throw new Error(p.reason);
  return [...p.chain.stages[0]!.argv];
}

const destructive = [
  "git reset --hard HEAD~1",
  "git reset --merge",
  "git reset --keep HEAD",
  "git checkout -- a.txt",
  "git checkout a.txt",
  "git checkout main a.txt",
  "git checkout -f main",
  "git checkout -B main",
  "git checkout --theirs a.txt",
  "git switch -f main",
  "git switch --discard-changes main",
  "git switch -C main",
  "git restore a.txt",
  "git restore --worktree --staged a.txt",
  "git clean -fd",
  "git clean -xdf",
  "git clean --force",
  "git stash drop",
  "git stash clear",
  "git branch -D x",
  "git branch -d --force x",
  "git branch -M main",
  "git -C . reset --hard",
];

const harmless = [
  "git checkout -b x",
  "git checkout --orphan x",
  "git checkout main",
  "git checkout -",
  "git reset --soft HEAD",
  "git reset",
  "git reset a.txt",
  "git switch main",
  "git switch -c x",
  "git restore --staged a.txt",
  "git clean -n",
  "git clean -fdn",
  "git clean -d",
  "git stash",
  "git stash pop",
  "git stash list",
  "git branch x",
  "git branch -d x",
  "git status",
];

describe("git forms that destroy work", () => {
  for (const cmd of destructive) test(`${cmd} destroys work`, () => expect(gitDestroysWork(argv(cmd), root)).toBe(true));
  for (const cmd of harmless) test(`${cmd} does not`, () => expect(gitDestroysWork(argv(cmd), root)).toBe(false));
});

describe("build mode follows it", () => {
  const opts = { mode: "build", projectRoot: root, stateDir: join(root, ".st"), registry: defaultRegistry() };
  test("git checkout -b x and git reset --soft run without asking", () => {
    for (const command of ["git checkout -b x", "git reset --soft HEAD"]) {
      expect(check("run_cmd", { command, cwd: root }, opts as never).verdict).toBe("allow");
    }
  });
  test("git clean -fd and git branch -D x ask as irreversible", () => {
    for (const command of ["git clean -fd", "git branch -D x"]) {
      const v = check("run_cmd", { command, cwd: root }, opts as never) as { verdict: string; askScope?: string };
      expect(v.verdict).toBe("ask");
      expect(v.askScope).toBe("irreversible");
    }
  });
});

describe("scenarios-fixes-2", () => {
  const tmpDirs: string[] = [];
  afterEach(() => {
    while (tmpDirs.length > 0) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  });

  test("git checkout and git switch both run in auto", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "scn-fix2-git-")));
    tmpDirs.push(root);
    const opts = { mode: "build", projectRoot: root, stateDir: join(root, ".st"), registry: defaultRegistry(), autoTier: true } as const;
    expect(check("run_cmd", { command: "git checkout -b feature/x", cwd: root }, opts as never).verdict).toBe("allow");
    expect(check("run_cmd", { command: "git switch -c feature/x", cwd: root }, opts as never).verdict).toBe("allow");
  });
});
