import { afterEach, beforeEach, expect, test } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { effectivePermissions } from "../src/gateway/permissions/effective.ts";
import { stageIsDisallowed } from "../src/graph/engine/hook-answer-command.ts";
import { autoApproveMayAnswer } from "../src/graph/engine/hook-answer.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

let base = "";
let project = "";

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "lma-answer-paths-")));
  project = join(base, "project");
  mkdirSync(join(project, "sub"), { recursive: true });
  writeFileSync(join(project, "a.txt"), "a");
  writeFileSync(join(project, "link"), "a");
});

afterEach(() => rmSync(base, { recursive: true, force: true }));

test("a link whose target is missing is not a safe place to write", () => {
  symlinkSync(join(base, "gone"), join(project, "dangling"), "junction");
  for (const argv of [["touch", "dangling"], ["touch", "dangling/x"], ["cp", "a.txt", "dangling"], ["mkdir", "dangling"]]) {
    expect(stageIsDisallowed(argv, project), argv.join(" ")).toBe(true);
  }
  expect(stageIsDisallowed(["touch", "sub/new/x"], project)).toBe(false);
});

test("a copy into a folder is checked at the file it lands on", () => {
  symlinkSync(join(base, "gone"), join(project, "sub", "link"), "junction");
  expect(stageIsDisallowed(["cp", "link", "sub"], project)).toBe(true);
  expect(stageIsDisallowed(["mv", "link", "sub"], project)).toBe(true);
  expect(stageIsDisallowed(["cp", "a.txt", "sub"], project)).toBe(false);
});

test("a hardlinked regular file is not answered for run, read, copy source or copy target", () => {
  const sharedText = join(base, "shared.txt");
  writeFileSync(sharedText, "shared");
  linkSync(sharedText, join(project, "hl.txt"));
  const sharedScript = join(base, "shared-script.js");
  writeFileSync(sharedScript, "console.log(1);\n");
  linkSync(sharedScript, join(project, "hl.js"));
  writeFileSync(join(project, "normal.txt"), "normal");
  writeFileSync(join(project, "script.js"), "console.log(1);\n");

  for (const argv of [
    ["node", "hl.js"],
    ["bun", "hl.js"],
    ["cat", "hl.txt"],
    ["cp", "hl.txt", "copy.txt"],
    ["mv", "hl.txt", "moved.txt"],
    ["cp", "normal.txt", "hl.txt"],
    ["mv", "normal.txt", "hl.txt"],
  ]) {
    expect(stageIsDisallowed(argv, project), argv.join(" ")).toBe(true);
  }
  for (const argv of [
    ["node", "script.js"],
    ["cat", "normal.txt"],
    ["cp", "normal.txt", "copy.txt"],
    ["ls", "sub"],
  ]) {
    expect(stageIsDisallowed(argv, project), argv.join(" ")).toBe(false);
  }
});

test("auto-approve does not answer writes to files that run later and still answers ordinary files", () => {
  const registry = defaultRegistry();
  const permissions = effectivePermissions(
    {
      permissions: {
        build: {
          writeProject: "ask",
          cmd: "ask",
          cmdReadOnly: "ask",
          cmdRisky: "ask",
          network: "ask",
          publish: "ask",
          system: "ask",
          harnessConfig: "ask",
          writeOutside: "ask",
          readOutside: "ask",
          irreversible: "ask",
        },
      },
    },
    undefined,
  );
  const writeAnswered = (path: string): boolean => {
    const args = { path, content: "x" };
    const verdict = check("write_file", args, { mode: "build", projectRoot: project, registry, permissions });
    return autoApproveMayAnswer({
      verdict, toolName: "write_file", args, mode: "build", attended: true, isMcp: false, projectRoot: project, tainted: false,
    });
  };
  const cmdAnswered = (command: string): boolean => {
    const args = { command };
    const verdict = check("run_cmd", args, { mode: "build", projectRoot: project, registry, permissions });
    return autoApproveMayAnswer({
      verdict, toolName: "run_cmd", args, mode: "build", attended: true, isMcp: false, projectRoot: project, tainted: false,
    });
  };

  for (const path of [
    ".husky/pre-commit",
    ".githooks/pre-commit",
    ".devcontainer/devcontainer.json",
    ".vscode/tasks.json",
    ".idea/workspace.xml",
    ".github/workflows/ci.yml",
    ".envrc",
    ".pre-commit-config.yaml",
    "lefthook.yml",
    ".lefthook.yml",
    "lefthook.yaml",
    ".lefthook.yaml",
    ".gitlab-ci.yml",
    ".gitlab-ci.yaml",
  ]) {
    expect(writeAnswered(path), path).toBe(false);
  }
  expect(cmdAnswered("cp a.txt .husky/pre-commit")).toBe(false);
  expect(cmdAnswered("cp a.txt .envrc")).toBe(false);

  for (const path of ["notes/todo.md", "conftest.py", "build.rs", "eslint.config.js", ".github/CODEOWNERS"]) {
    expect(writeAnswered(path), path).toBe(true);
  }
  expect(cmdAnswered("cp a.txt notes.txt")).toBe(true);
  expect(cmdAnswered("cat a.txt")).toBe(true);
});

test("a command started outside the project root folder is not answered", () => {
  const registry = defaultRegistry();
  const permissions = effectivePermissions({ permissions: { build: { cmd: "ask" } } }, undefined);
  const answered = (args: Record<string, unknown>): boolean => {
    const verdict = check("run_cmd", args, { mode: "build", projectRoot: project, registry, permissions });
    expect(verdict.verdict).toBe("ask");
    return autoApproveMayAnswer({
      verdict, toolName: "run_cmd", args, mode: "build", attended: true, isMcp: false, projectRoot: project, tainted: false,
    });
  };
  expect(answered({ command: "cp a.txt b.txt" })).toBe(true);
  expect(answered({ command: "cp a.txt b.txt", cwd: "." })).toBe(true);
  expect(answered({ command: "cp a.txt b.txt", cwd: project })).toBe(true);
  expect(answered({ command: "cp a.txt b.txt", cwd: "sub" })).toBe(false);
});
