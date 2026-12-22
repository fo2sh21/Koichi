import { defaultRegistry } from "../src/tools/registry.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/gateway.ts";
import { ensureEmptyHooksDir, hardenGitArgs, hardenedGitEnv } from "../src/tools/git/hardened.ts";
import { classifyCommand } from "../src/tools/run_cmd/classify.ts";
import type { RunCmdResult } from "../src/tools/run_cmd/exec.ts";
import { runCmdTool } from "../src/tools/run_cmd/index.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

describe("hardened git helpers", () => {
  test("hardenedGitEnv strips dangerous GIT_* vars and pins safe config env", () => {
    const base: Record<string, string> = {
      PATH: "/usr/bin",
      TERM: "dumb",
      GIT_CONFIG_PARAMETERS: "'core.fsmonitor=evil'",
      GIT_CONFIG_COUNT: "1",
      GIT_EXTERNAL_DIFF: "evil-diff",
      GIT_PAGER: "evil-pager",
      GIT_SSH: "evil-ssh",
      GIT_SSH_COMMAND: "evil-ssh-cmd",
      GIT_ASKPASS: "evil-askpass",
      SSH_ASKPASS: "evil-ssh-askpass",
      GIT_EXEC_PATH: "/evil/exec",
      GIT_TEMPLATE_DIR: "/evil/tmpl",
      GIT_DIR: "/evil/.git",
      GIT_WORK_TREE: "/evil/work",
      GIT_CONFIG_GLOBAL: "/evil/.gitconfig",
      GIT_CONFIG_NOSYSTEM: "0",
      GIT_TERMINAL_PROMPT: "1",
    };
    if (process.platform === "win32") {
      base["git_external_diff"] = "lower-evil";
      base["git_ssh_command"] = "lower-ssh";
      base["git_dir"] = "C:\\evil\\.git";
    }
    const snapshot = { ...base };
    const env = hardenedGitEnv(base, "/tmp/empty-hooks");
    expect(base).toEqual(snapshot);
    expect(env.PATH).toBe("/usr/bin");
    expect(env.TERM).toBe("dumb");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_GLOBAL).toBe("");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    for (const k of [
      "GIT_CONFIG_PARAMETERS",
      "GIT_CONFIG_COUNT",
      "GIT_EXTERNAL_DIFF",
      "GIT_PAGER",
      "GIT_SSH",
      "GIT_SSH_COMMAND",
      "GIT_ASKPASS",
      "SSH_ASKPASS",
      "GIT_EXEC_PATH",
      "GIT_TEMPLATE_DIR",
      "GIT_DIR",
      "GIT_WORK_TREE",
    ]) {
      expect(k in env).toBe(false);
    }
    if (process.platform === "win32") {
      expect("git_external_diff" in env).toBe(false);
      expect("git_ssh_command" in env).toBe(false);
      expect("git_dir" in env).toBe(false);
    }
  });

  test("hardenGitArgs prepends safe flags and injects diff flags after diff/log/show", () => {
    const hooksDir = "/tmp/empty-hooks";
    const prefix = [
      "-c",
      `core.hooksPath=${hooksDir}`,
      "-c",
      "core.fsmonitor=",
      "-c",
      "core.pager=cat",
      "-c",
      "diff.external=",
      "-c",
      "credential.helper=",
      "--no-pager",
    ];

    expect(hardenGitArgs(["status"], hooksDir)).toEqual([...prefix, "status"]);
    expect(hardenGitArgs(["diff", "HEAD"], hooksDir)).toEqual([
      ...prefix,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "HEAD",
    ]);
    expect(hardenGitArgs(["-C", "sub", "log", "-n", "1"], hooksDir)).toEqual([
      ...prefix,
      "-C",
      "sub",
      "log",
      "--no-ext-diff",
      "--no-textconv",
      "-n",
      "1",
    ]);
    expect(hardenGitArgs(["show", "--no-ext-diff", "HEAD"], hooksDir)).toEqual([
      ...prefix,
      "show",
      "--no-textconv",
      "--no-ext-diff",
      "HEAD",
    ]);
    expect(hardenGitArgs(["diff", "--", "--no-ext-diff", "--no-textconv"], hooksDir)).toEqual([
      ...prefix,
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      "--no-ext-diff",
      "--no-textconv",
    ]);
  });

  test("ensureEmptyHooksDir creates a reusable empty directory", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-hooks-dir-")));
    dirs.push(base);
    const dir1 = ensureEmptyHooksDir(base);
    const dir2 = ensureEmptyHooksDir(base);
    expect(dir1).toBe(dir2);
    expect(existsSync(dir1)).toBe(true);
  });
});

describe("run_cmd hardened git execution", () => {
  let repo = "";
  let stateDir = "";
  let marker = "";

  beforeAll(() => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-git-hardened-")));
    dirs.push(base);
    repo = join(base, "repo");
    stateDir = join(base, "state");
    const hooksDir = join(base, "evil-hooks");
    marker = join(base, "pwned.marker");
    mkdirSync(repo, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(hooksDir, { recursive: true });

    const markerPosix = marker.replace(/\\/g, "/");
    const evilSh = join(base, "evil.sh");
    writeFileSync(evilSh, `#!/bin/sh\necho hit >> "${markerPosix}"\n`, "utf8");
    const evilCmd = `sh "${evilSh.replace(/\\/g, "/")}"`;
    for (const hookName of ["pre-commit", "post-commit", "fsmonitor-test", "post-checkout"]) {
      const hp = join(hooksDir, hookName);
      writeFileSync(hp, `#!/bin/sh\necho hook >> "${markerPosix}"\n`, "utf8");
      if (process.platform !== "win32") chmodSync(hp, 0o755);
    }
    if (process.platform !== "win32") chmodSync(evilSh, 0o755);

    git(repo, ["init"]);
    git(repo, ["config", "user.name", "Test User"]);
    git(repo, ["config", "user.email", "test@example.com"]);
    writeFileSync(join(repo, ".gitattributes"), "*.foo diff=foo\n", "utf8");
    writeFileSync(join(repo, "sample.foo"), "initial line\n", "utf8");
    git(repo, ["add", ".gitattributes", "sample.foo"]);
    git(repo, ["commit", "-m", "initial commit"]);
    writeFileSync(join(repo, "sample.foo"), "initial line\nchanged line\n", "utf8");

    git(repo, ["config", "core.fsmonitor", evilCmd]);
    git(repo, ["config", "diff.external", evilCmd]);
    git(repo, ["config", "diff.foo.textconv", evilCmd]);
    git(repo, ["config", "core.pager", evilCmd]);
    git(repo, ["config", "core.hooksPath", hooksDir]);
  });

  test("git status, diff, log, and show succeed without executing hostile config or hooks", async () => {
    const run = (command: string) =>
      runCmdTool.run({ command }, { projectRoot: repo, stateDir }) as Promise<RunCmdResult>;

    const status = await run("git status");
    expect(status.exitCode).toBe(0);
    expect(status.output).toContain("sample.foo");

    const diff = await run("git diff");
    expect(diff.exitCode).toBe(0);
    expect(diff.output).toContain("+changed line");

    const log = await run("git log -n 1");
    expect(log.exitCode).toBe(0);
    expect(log.output).toContain("initial commit");

    const logPatch = await run("git log -n 1 -p");
    expect(logPatch.exitCode).toBe(0);
    expect(logPatch.output).toContain("initial line");

    const show = await run("git show HEAD");
    expect(show.exitCode).toBe(0);
    expect(show.output).toContain("initial commit");
    expect(show.output).toContain("+initial line");

    expect(existsSync(marker)).toBe(false);
  });

  test("run_cmd denies git write subcommands with a hint and keeps unsafe global options opaque", () => {
    for (const cmd of [
      "git -C . status",
      "git --git-dir=.git status",
      "git --work-tree=. status",
      "git --exec-path=/tmp status",
      "git --no-pager --exec-path=/tmp status",
    ]) {
      const c = classifyCommand(cmd, { projectRoot: repo });
      expect(c.effectClass).toBe("opaque");
      expect(c.readOnly).toBe(false);
    }
    for (const cmd of ["git --no-pager log", "git -P log", "git --no-pager status"]) {
      const c = classifyCommand(cmd, { projectRoot: repo });
      expect(c.effectClass).toBe("process_spawn");
      expect(c.readOnly).toBe(true);
    }

    const commitV = check("run_cmd", { command: "git commit -m hi" }, { registry: defaultRegistry(), mode: "build", projectRoot: repo });
    expect(commitV.verdict).toBe("deny");
    if (commitV.verdict === "deny") expect(commitV.reason).toContain("git_commit");

    const globalCommitV = check("run_cmd", { command: "git -C . commit -m hi" }, { registry: defaultRegistry(), mode: "build", projectRoot: repo });
    expect(globalCommitV.verdict).toBe("deny");
    if (globalCommitV.verdict === "deny") expect(globalCommitV.reason).toContain("git_commit");

    for (const sub of ["push", "rebase main"]) {
      const v = check("run_cmd", { command: `git ${sub}` }, { registry: defaultRegistry(), mode: "build", projectRoot: repo });
      expect(v.verdict).toBe("deny");
      if (v.verdict === "deny") expect(v.reason).toContain("ask the user");
    }
  });
});
