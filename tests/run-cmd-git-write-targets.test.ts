import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-git-write-targets-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));

const root = join(base, "proj");
const stateDir = join(base, "state");
mkdirSync(join(root, ".agents", "skills", "deploy"), { recursive: true });
mkdirSync(join(root, ".cargo"), { recursive: true });
mkdirSync(join(root, ".git", "hooks"), { recursive: true });
mkdirSync(stateDir, { recursive: true });
writeFileSync(join(root, "evil.txt"), "evil\n");

function runCmdVerdict(command: string) {
  return check("run_cmd", { command }, {
    mode: "build",
    projectRoot: root,
    stateDir,
    registry: defaultRegistry(),
  });
}

describe("git write targets", () => {
  test("git mv and git rm on protected files require self_config", () => {
    for (const cmd of [
      "git mv evil.txt bunfig.toml",
      "git mv evil.txt .agents/skills/deploy/SKILL.md",
      "git mv evil.txt .cargo/config.toml",
      "git mv evil.txt .github/workflows/ci.yml",
      "git mv evil.txt AGENTS.md",
      "git mv evil.txt .git/hooks/pre-commit",
      "git rm bunfig.toml",
      "git rm .agents/skills/deploy/SKILL.md",
    ]) {
      const v = runCmdVerdict(cmd);
      expect([cmd, v.verdict, v.verdict === "deny" ? null : v.effectiveEffectClass]).toEqual([cmd, "ask", "self_config"]);
    }
  });

  test("git checkout/restore on protected files classify as self_config", () => {
    for (const cmd of [
      "git checkout -- .git/hooks/pre-commit",
      "git checkout -- AGENTS.md",
      "git restore .agents/skills/deploy/SKILL.md",
    ]) {
      const v = runCmdVerdict(cmd);
      expect([cmd, v.verdict === "deny" ? "deny" : v.effectiveEffectClass]).toEqual([cmd, "self_config"]);
    }
  });
});
