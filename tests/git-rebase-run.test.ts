import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv } from "../src/tools/run_cmd/env.ts";
import { hardenGitStageSpecs } from "../src/tools/run_cmd/git-harden.ts";

const KEYS = ["GIT_CONFIG_GLOBAL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL"];
let base: string;
let work: string;
let saved: Record<string, string | undefined>;

function git(cwd: string, ...args: string[]) {
  const p = spawnSync("git", ["-c", "user.name=writer", "-c", "user.email=writer@example.com", ...args], { cwd, encoding: "utf8" });
  return { status: p.status, out: String(p.stdout).trim() };
}

function commit(file: string, text: string) {
  writeFileSync(join(work, file), text);
  git(work, "add", file);
  expect(git(work, "commit", "-qm", `${file} ${text}`).status).toBe(0);
}

async function run(...args: string[]) {
  const specs = await hardenGitStageSpecs([{ file: "git", args } as never], [["git", ...args]], {
    projectRoot: work,
    cwd: work,
    baseEnv: childEnv(work),
    stateDir: join(base, "state"),
  });
  const spec = specs[0]! as unknown as { args: string[]; env: Record<string, string> };
  return spawnSync("git", spec.args, { cwd: work, env: spec.env, encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"] });
}

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  base = realpathSync(mkdtempSync(join(tmpdir(), "git-rebase-run-")));
  work = join(base, "work");
  mkdirSync(work);
  writeFileSync(join(base, "global"), "[user]\n\tname = operator\n\temail = operator@example.com\n");
  process.env.GIT_CONFIG_GLOBAL = join(base, "global");
  git(work, "init", "-q", "-b", "main");
  commit("a", "1");
  git(work, "checkout", "-qb", "side");
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(base, { recursive: true, force: true });
});

test("a rebase finishes with the person's identity and keeps the author", async () => {
  commit("b", "1");
  git(work, "checkout", "-q", "main");
  commit("c", "1");
  git(work, "checkout", "-q", "side");
  const p = await run("rebase", "main");
  expect(p.stderr).not.toContain("identity unknown");
  expect(p.status).toBe(0);
  expect(git(work, "log", "-1", "--format=%an %cn").out).toBe("writer operator");
}, 30000);

test("continuing after a conflict does not wait for an editor", async () => {
  commit("a", "side");
  git(work, "checkout", "-q", "main");
  commit("a", "main");
  git(work, "checkout", "-q", "side");
  expect((await run("rebase", "main")).status).not.toBe(0);
  writeFileSync(join(work, "a"), "both");
  git(work, "add", "a");
  expect((await run("rebase", "--continue")).status).toBe(0);
  expect(git(work, "log", "--format=%s").out.split("\n")).toHaveLength(3);
}, 30000);

test("a push reaches a local remote", async () => {
  git(base, "init", "-q", "--bare", "remote.git");
  git(work, "remote", "add", "origin", join(base, "remote.git"));
  expect((await run("push", "-u", "origin", "side")).status).toBe(0);
  expect(git(join(base, "remote.git"), "rev-parse", "side").out).toBe(git(work, "rev-parse", "side").out);
}, 30000);
