import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
