import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { gitDestroysWork } from "../src/tools/run_cmd/git-destructive.ts";
import { classifyStage, exeBaseOf, gitSubcommand } from "../src/tools/run_cmd/table.ts";

describe("rt9 git leading globals (#417)", () => {
  test("pager-only globals are transparent to classification and subcommand readers", () => {
    const rows = [
      { argv: ["git", "--no-pager", "status"], sub: "status" },
      { argv: ["git", "-P", "status"], sub: "status" },
      { argv: ["git", "--no-pager", "-P", "diff", "--stat"], sub: "diff" },
      { argv: ["git", "-P", "--no-pager", "log", "-n", "5", "--oneline"], sub: "log" },
      { argv: ["git", "--no-pager", "config", "get", "user.name"], sub: "config" },
      { argv: ["git", "--no-pager", "branch", "--list"], sub: "branch" },
    ];
    for (const { argv, sub } of rows) {
      expect(exeBaseOf(argv[0]!)).toBe("git");
      expect(gitSubcommand(argv.slice(1))[0]).toBe(sub);
      const c = classifyStage(argv);
      expect(c.effectClass).toBe("process_spawn");
      expect(c.readOnly).toBe(true);
    }
  });

  test("unsafe global options stay opaque before and after pager flags", () => {
    const unsafe = [
      ["git", "-C", "src", "status"],
      ["git", "-C", "../repo", "status"],
      ["git", "-c", "core.fsmonitor=x", "status"],
      ["git", "--config-env=HOME=x", "status"],
      ["git", "--exec-path", "/tmp", "status"],
      ["git", "--exec-path=/tmp", "status"],
      ["git", "--git-dir", ".git", "status"],
      ["git", "--git-dir=.git", "status"],
      ["git", "--work-tree", ".", "status"],
      ["git", "--work-tree=.", "status"],
      ["git", "--attr-source", "HEAD", "status"],
      ["git", "--no-pager", "-c", "core.fsmonitor=x", "status"],
      ["git", "--no-pager", "--config-env=HOME=x", "status"],
      ["git", "--no-pager", "--exec-path=/tmp", "status"],
      ["git", "-P", "--git-dir=.git", "status"],
      ["git", "--no-pager", "--work-tree=.", "status"],
      ["git", "--no-pager", "-C", "src", "status"],
      ["git", "--no-pager", "--unknown", "status"],
      ["git", "-P", "--unknown", "status"],
      ["git", "--no-pager"],
    ];
    for (const argv of unsafe) {
      const c = classifyStage(argv);
      expect({ argv, effectClass: c.effectClass, readOnly: c.readOnly }).toEqual({
        argv,
        effectClass: "opaque",
        readOnly: false,
      });
    }
  });

  test("pager-only push stays external and destructive reset is unchanged", () => {
    for (const argv of [
      ["git", "--no-pager", "push"],
      ["git", "-P", "push"],
      ["git", "--no-pager", "push", "origin"],
      ["git", "-P", "-P", "push"],
    ]) {
      expect(classifyStage(argv).effectClass).toBe("external_service");
      expect(classifyStage(argv).readOnly).toBe(false);
    }
    expect(gitSubcommand(["--no-pager", "push"])[0]).toBe("push");
    expect(gitSubcommand(["-P", "reset", "--hard"])[0]).toBe("reset");
    expect(gitDestroysWork(["git", "--no-pager", "reset", "--hard"], process.cwd())).toBe(true);
    expect(gitDestroysWork(["git", "-P", "reset", "--hard"], process.cwd())).toBe(true);
    expect(gitDestroysWork(["git", "--no-pager", "reset", "--soft"], process.cwd())).toBe(false);
    expect(gitDestroysWork(["git", "--no-pager", "status"], process.cwd())).toBe(false);
  });

  test("build mode allows pager-only read-only commands and keeps reset/push guarded", () => {
    const base = mkdtempSync(join(tmpdir(), "rt9-b7-git-"));
    const stateDir = join(base, "state");
    const proj = join(base, "proj");
    const prevCfg = process.env.KOICHI_USER_CONFIG;
    process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
    try {
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(join(proj, "src"), { recursive: true });
      const reg = defaultRegistry();
      const opts = { registry: reg, mode: "build" as const, projectRoot: proj, stateDir };
      for (const command of [
        "git --no-pager diff --stat",
        "git --no-pager log -n 5 --oneline",
        "git -P status",
      ]) {
        const v = check("run_cmd", { command }, opts);
        expect({ command, verdict: v.verdict }).toEqual({ command, verdict: "allow" });
      }
      const reset = check("run_cmd", { command: "git --no-pager reset --hard" }, opts) as {
        verdict: string;
        askScope?: string;
      };
      expect(reset.verdict).toBe("ask");
      expect(reset.askScope).toBe("irreversible");
      const push = check("run_cmd", { command: "git --no-pager push" }, opts);
      expect(push.verdict).toBe("deny");
    } finally {
      if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
      else process.env.KOICHI_USER_CONFIG = prevCfg;
      rmSync(base, { recursive: true, force: true });
    }
  });
});
