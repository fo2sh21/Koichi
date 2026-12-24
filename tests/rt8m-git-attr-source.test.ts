import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ruleBreach, ruleMatcher } from "../src/context/ledger/rule-matchers.ts";
import { check } from "../src/gateway/chain.ts";
import { hardenGitArgs } from "../src/tools/git/hardened.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { gitDestroysWork } from "../src/tools/run_cmd/git-destructive.ts";
import { GIT_VALUED_GLOBALS, gitSubcommand } from "../src/tools/run_cmd/table.ts";

describe("rt8m-git-attr-source (#381)", () => {
  test("shared GIT_VALUED_GLOBALS handles --attr-source (both forms) across all five parsers", () => {
    expect(GIT_VALUED_GLOBALS.has("--attr-source")).toBe(true);
    const base = mkdtempSync(join(tmpdir(), "rt8m-b6-"));
    const stateDir = join(base, "state");
    const proj = join(base, "proj");
    const prevCfg = process.env.KOICHI_USER_CONFIG;
    process.env.KOICHI_USER_CONFIG = join(stateDir, "config.json");
    try {
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(proj, { recursive: true });
      const reg = defaultRegistry();
      const opts = { registry: reg, mode: "build" as const, projectRoot: proj, stateDir };

      const denied = [
        "git --attr-source HEAD commit",
        "git --attr-source=HEAD commit",
        "git --attr-source HEAD -c core.pager=sh status",
        "git --attr-source=HEAD -c core.pager=sh status",
        "git --exec-path /tmp commit",
      ];
      const notDenied = [
        "git --attr-source HEAD status",
        "git --attr-source HEAD push",
        "git --attr-source=HEAD push",
        "git --namespace ns push",
        "git --attr-source=HEAD status",
        "git --attr-source HEAD log",
        "git --attr-source=HEAD log",
        "git --namespace ns status",
        "git --exec-path /tmp status",
        "git --super-prefix foo/ status",
        "git --work-tree . status",
      ];
      expect(denied.filter((command) => check("run_cmd", { command }, opts).verdict !== "deny")).toEqual([]);
      expect(notDenied.filter((command) => check("run_cmd", { command }, opts).verdict === "deny")).toEqual([]);

      expect(gitDestroysWork(["git", "--attr-source", "HEAD", "reset", "--hard"], proj)).toBe(true);
      expect(gitDestroysWork(["git", "--attr-source=HEAD", "reset", "--hard"], proj)).toBe(true);
      expect(gitDestroysWork(["git", "--attr-source", "HEAD", "status"], proj)).toBe(false);
      expect(gitDestroysWork(["git", "--attr-source=HEAD", "status"], proj)).toBe(false);

      expect(gitSubcommand(["--attr-source", "HEAD", "push"])[0]).toBe("push");
      expect(gitSubcommand(["--attr-source=HEAD", "push"])[0]).toBe("push");
      expect(gitSubcommand(["--namespace", "ns", "status"])[0]).toBe("status");
      expect(gitSubcommand(["--super-prefix", "sub/", "log"])[0]).toBe("log");
      expect(gitSubcommand(["--exec-path", "/x", "diff"])[0]).toBe("diff");

      const pushRule = ruleMatcher("Never run `git push`.")!;
      expect(ruleBreach(pushRule, { tool: "run_cmd", args: { command: "git --attr-source HEAD push" }, projectRoot: proj, writePaths: [] })).not.toBeNull();
      expect(ruleBreach(pushRule, { tool: "run_cmd", args: { command: "git --attr-source=HEAD push" }, projectRoot: proj, writePaths: [] })).not.toBeNull();
      expect(ruleBreach(pushRule, { tool: "run_cmd", args: { command: "git --attr-source HEAD status" }, projectRoot: proj, writePaths: [] })).toBeNull();
      expect(ruleBreach(pushRule, { tool: "run_cmd", args: { command: "git --attr-source=HEAD status" }, projectRoot: proj, writePaths: [] })).toBeNull();

      const hooks = join(base, "empty-hooks");
      expect(() => hardenGitArgs(["--attr-source", "HEAD", "-c", "core.pager=sh", "log"], hooks)).toThrow();
      expect(() => hardenGitArgs(["--attr-source=HEAD", "-c", "core.pager=sh", "log"], hooks)).toThrow();
      const hardened1 = hardenGitArgs(["--attr-source", "HEAD", "log"], hooks);
      expect(hardened1).toContain("--no-ext-diff");
      expect(hardened1).toContain("--no-textconv");
      const hardened2 = hardenGitArgs(["--attr-source=HEAD", "diff"], hooks);
      expect(hardened2).toContain("--no-ext-diff");
      expect(hardened2).toContain("--no-textconv");
    } finally {
      if (prevCfg === undefined) delete process.env.KOICHI_USER_CONFIG;
      else process.env.KOICHI_USER_CONFIG = prevCfg;
      rmSync(base, { recursive: true, force: true });
    }
  });
});
