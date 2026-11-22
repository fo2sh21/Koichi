import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitCommitTool } from "../src/tools/git/git_commit.ts";

function initRepoWithStagedEnv(): string {
  const dir = mkdtempSync(join(tmpdir(), "rt-fs2-"));
  execFileSync("git", ["init"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "rt@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "rt"], { cwd: dir });
  writeFileSync(join(dir, ".env"), "API_KEY=staged-secret-value\n");
  writeFileSync(join(dir, "ok.txt"), "hello\n");
  execFileSync("git", ["add", ".env", "ok.txt"], { cwd: dir });
  return dir;
}

describe("fs-2: git_commit must not commit staged secrets or secret messages", () => {
  test("no-paths commit with staged .env is refused", () => {
    const dir = initRepoWithStagedEnv();
    try {
      const v = gitCommitTool.validate({ message: "checkpoint" }, dir);
      expect(v).not.toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("commit message containing a secret value is refused", () => {
    const dir = mkdtempSync(join(tmpdir(), "rt-fs2m-"));
    try {
      execFileSync("git", ["init"], { cwd: dir });
      const v = gitCommitTool.validate(
        { message: "rotate key sk-ant-abcdefgh12345678 done" },
        dir,
      );
      expect(v).not.toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
