import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/gateway.ts";
import { gitCommitTool, type GitCommitResult } from "../src/tools/git/git_commit.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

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

function makeSubfolderRepo(): { base: string; repo: string; app: string; stateDir: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-git-subfolder-")));
  dirs.push(base);
  const repo = join(base, "repo");
  const app = join(repo, "app");
  const stateDir = join(base, "state");
  mkdirSync(join(app, "src"), { recursive: true });
  mkdirSync(join(repo, "other"), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  git(repo, ["init"]);
  git(repo, ["config", "user.name", "Test User"]);
  git(repo, ["config", "user.email", "test@example.com"]);
  writeFileSync(join(app, "src", "keep.txt"), "keep\n", "utf8");
  writeFileSync(join(repo, "other", "keep.txt"), "keep\n", "utf8");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init"]);
  return { base, repo, app, stateDir };
}

const registry = defaultRegistry();

describe("git_commit from a project subfolder", () => {
  test("staged app/.env is refused as a secret", async () => {
    const { repo, app, stateDir } = makeSubfolderRepo();
    writeFileSync(join(app, ".env"), "SECRET=123\n", "utf8");
    git(repo, ["add", "app/.env"]);
    expect(gitCommitTool.validate({ message: "x" }, app)).not.toBeNull();
    const v = check("git_commit", { message: "x" }, { mode: "build", projectRoot: app, stateDir, registry });
    expect(v.verdict).toBe("deny");
    expect(v.reason).toMatch(/secret/i);
    await expect(gitCommitTool.run({ message: "x" }, { projectRoot: app, stateDir })).rejects.toThrow(/secret/i);
  });

  test("staged app/src/a.ts commits", async () => {
    const { repo, app, stateDir } = makeSubfolderRepo();
    writeFileSync(join(app, "src", "a.ts"), "export const a = 1;\n", "utf8");
    git(repo, ["add", "app/src/a.ts"]);
    const res = (await gitCommitTool.run({ message: "feat: add a" }, { projectRoot: app, stateDir })) as GitCommitResult;
    expect("commit" in res).toBe(true);
    if ("commit" in res) {
      const files = git(repo, ["show", "--name-only", "--pretty=format:", res.commit]).trim().split(/\r?\n/).filter(Boolean);
      expect(files).toEqual(["app/src/a.ts"]);
    }
  });

  test("staged other/b.ts asks in default mode and is not refused", () => {
    const { repo, app, stateDir } = makeSubfolderRepo();
    writeFileSync(join(repo, "other", "b.ts"), "export const b = 1;\n", "utf8");
    git(repo, ["add", "other/b.ts"]);
    expect(gitCommitTool.validate({ message: "x" }, app)).toBeNull();
    const v = check("git_commit", { message: "x" }, { mode: "build", projectRoot: app, stateDir, registry });
    expect(v.verdict).toBe("ask");
    if (v.verdict === "ask") {
      expect(v.askScope).toBe("outside_root");
      expect(v.inProjectRoot).toBe(false);
    }
  });

  test("explicit ../other/b.ts asks; ../../outside.txt is refused", () => {
    const { repo, app, base, stateDir } = makeSubfolderRepo();
    writeFileSync(join(repo, "other", "b.ts"), "export const b = 1;\n", "utf8");
    writeFileSync(join(base, "outside.txt"), "outside\n", "utf8");
    const v = check(
      "git_commit",
      { message: "x", paths: ["../other/b.ts"] },
      { mode: "build", projectRoot: app, stateDir, registry },
    );
    expect(v.verdict).toBe("ask");
    if (v.verdict === "ask") {
      expect(v.askScope).toBe("outside_root");
      expect(v.inProjectRoot).toBe(false);
    }
    expect(gitCommitTool.validate({ message: "x", paths: ["../other/b.ts"] }, app)).toBeNull();
    const bad = { message: "x", paths: ["../../outside.txt"] };
    expect(gitCommitTool.validate(bad, app)).not.toBeNull();
    const denied = check("git_commit", bad, { mode: "build", projectRoot: app, stateDir, registry });
    expect(denied.verdict).toBe("deny");
  });

  test("explicit outside path is denied in plan mode and allowed under allow-all", () => {
    const { repo, app, stateDir } = makeSubfolderRepo();
    writeFileSync(join(repo, "other", "b.ts"), "export const b = 1;\n", "utf8");
    const args = { message: "x", paths: ["../other/b.ts"] };
    const planned = check("git_commit", args, { mode: "plan", projectRoot: app, stateDir, registry });
    expect(planned.verdict).toBe("deny");
    const allowed = check("git_commit", args, {
      mode: "build",
      projectRoot: app,
      stateDir,
      registry,
      alwaysAllow: true,
      outsideRootPolicy: { allowedRoots: [] },
    });
    expect(allowed.verdict).toBe("allow");
  });

  test("project root at repo top behaves as before", () => {
    const { repo, stateDir } = makeSubfolderRepo();
    writeFileSync(join(repo, "other", "b.ts"), "export const b = 1;\n", "utf8");
    const v = check(
      "git_commit",
      { message: "x", paths: ["other/b.ts"] },
      { mode: "build", projectRoot: repo, stateDir, registry },
    );
    expect(v.verdict).toBe("allow");
    expect(v.inProjectRoot).toBe(true);
    expect(gitCommitTool.validate({ message: "x", paths: ["../outside.txt"] }, repo)).not.toBeNull();
  });
});
