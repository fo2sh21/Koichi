import { describe, expect, test } from "bun:test";
import { execSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitCommitTool, type GitCommitResult } from "../src/tools/git/git_commit.ts";

const dirs: string[] = [];
function tmpRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "fs3-1-"));
  dirs.push(d);
  const root = join(d, "proj");
  mkdirSync(root, { recursive: true });
  execSync("git init -q", { cwd: root });
  execSync("git config user.email t@t.t && git config user.name t", { cwd: root });
  return root;
}
describe("fs3-1 git_commit explicit paths bound the commit", () => {
  test("pre-staged unlisted file is not committed", async () => {
    const root = tmpRepo();
    writeFileSync(join(root, "allowed.txt"), "v1");
    writeFileSync(join(root, "extra.txt"), "v1");
    execSync("git add allowed.txt extra.txt", { cwd: root });
    execSync("git commit -qm init", { cwd: root });
    writeFileSync(join(root, "allowed.txt"), "v2");
    writeFileSync(join(root, "extra.txt"), "EVIL");
    execSync("git add allowed.txt extra.txt", { cwd: root });
    const res = (await gitCommitTool.run(
      { message: "update", paths: ["allowed.txt"] },
      { projectRoot: root, allowedRoots: [] as string[], stateDir: join(root, ".state") },
    )) as GitCommitResult;
    if (!("commit" in res)) throw new Error(`commit failed: ${JSON.stringify(res)}`);
    const files = execSync("git show --name-only --format= HEAD", { cwd: root }).toString().trim().split("\n");
    expect(files).toEqual(["allowed.txt"]);
    rmSync(root, { recursive: true, force: true });
  });
});
