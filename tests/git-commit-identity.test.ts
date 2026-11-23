import { afterAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitCommitTool, type GitCommitResult } from "../src/tools/git/git_commit.ts";

const dirs: string[] = [];
const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

afterAll(() => {
  process.env.HOME = saved.HOME;
  process.env.USERPROFILE = saved.USERPROFILE;
  if (saved.HOME === undefined) delete process.env.HOME;
  if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE;
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function git(cwd: string, args: string[], env: Record<string, string | undefined>): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...env } });
}

describe("git_commit identity", () => {
  test("a repo with no local identity commits with the user's global identity", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-git-ident-")));
    dirs.push(base);
    const home = join(base, "home");
    const repo = join(base, "repo");
    const stateDir = join(base, "state");
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Global Person\n\temail = global@example.invalid\n");
    const homeEnv = { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1" };
    git(repo, ["init", "-q"], homeEnv);
    writeFileSync(join(repo, "a.txt"), "one\n");
    process.env.HOME = home;
    process.env.USERPROFILE = home;

    const out = (await gitCommitTool.run(
      { message: "Add a", paths: ["a.txt"] },
      { projectRoot: repo, stateDir },
    )) as GitCommitResult;

    expect(JSON.stringify(out)).toContain("\"commit\"");
    expect(git(repo, ["log", "-1", "--format=%an <%ae>|%cn <%ce>"], homeEnv).trim()).toBe(
      "Global Person <global@example.invalid>|Global Person <global@example.invalid>",
    );
  });

  test("a repo identity still beats the global one", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-git-ident-")));
    dirs.push(base);
    const home = join(base, "home");
    const repo = join(base, "repo");
    const stateDir = join(base, "state");
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Global Person\n\temail = global@example.invalid\n");
    const homeEnv = { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1" };
    git(repo, ["init", "-q"], homeEnv);
    git(repo, ["config", "user.name", "Repo Person"], homeEnv);
    git(repo, ["config", "user.email", "repo@example.invalid"], homeEnv);
    writeFileSync(join(repo, "a.txt"), "one\n");
    process.env.HOME = home;
    process.env.USERPROFILE = home;

    const out = (await gitCommitTool.run(
      { message: "Add a", paths: ["a.txt"] },
      { projectRoot: repo, stateDir },
    )) as GitCommitResult;

    expect(JSON.stringify(out)).toContain("\"commit\"");
    expect(git(repo, ["log", "-1", "--format=%an <%ae>"], homeEnv).trim()).toBe("Repo Person <repo@example.invalid>");
  });

  test("the user's core.autocrlf applies, so CRLF files are stored as LF", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-git-ident-")));
    dirs.push(base);
    const home = join(base, "home");
    const repo = join(base, "repo");
    const stateDir = join(base, "state");
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(home, ".gitconfig"),
      "[user]\n\tname = Global Person\n\temail = global@example.invalid\n[core]\n\tautocrlf = true\n",
    );
    const homeEnv = { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1" };
    git(repo, ["init", "-q"], homeEnv);
    writeFileSync(join(repo, "a.txt"), "one\r\ntwo\r\n");
    process.env.HOME = home;
    process.env.USERPROFILE = home;

    const out = (await gitCommitTool.run(
      { message: "Add a", paths: ["a.txt"] },
      { projectRoot: repo, stateDir },
    )) as GitCommitResult;

    expect(JSON.stringify(out)).toContain("\"commit\"");
    expect(git(repo, ["cat-file", "-p", "HEAD:a.txt"], homeEnv)).toBe("one\ntwo\n");
  });
});
