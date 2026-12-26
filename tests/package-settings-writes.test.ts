import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { isSelfConfigPath, isSelfConfigWritePath } from "../src/tools/contracts.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-pkg-settings-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const root = join(base, "proj");
const stateDir = join(base, "state");
mkdirSync(root, { recursive: true });
mkdirSync(stateDir, { recursive: true });

const PROTECTED = [
  "pip.conf",
  "venv/pip.ini",
  "uv.toml",
  ".condarc",
  "bunfig.toml",
  "BUNFIG.TOML",
  ".yarnrc.yml",
  "NuGet.Config",
  ".cargo/config.toml",
  ".agents/skills/deploy/SKILL.md",
  ".claude/skills/deploy/scripts/run.py",
];
const ORDINARY = ["package.json", "pyproject.toml", "requirements.txt", "config.toml", "skills/readme.md", ".agents/notes.md", "docs/uv.toml.md"];

function write(path: string, approvalsAllow: string[] = []) {
  return check("write_file", { path, content: "x" }, { mode: "build", projectRoot: root, stateDir, registry: defaultRegistry(), approvalsAllow });
}

describe("agent writes to package settings and skill folders", () => {
  test("count as self-config, and ordinary project files do not", () => {
    for (const p of PROTECTED) expect([p, isSelfConfigWritePath(join(root, p))]).toEqual([p, true]);
    for (const p of ORDINARY) expect([p, isSelfConfigWritePath(join(root, p))]).toEqual([p, false]);
  });

  test("reading and checkpointing them is unchanged", () => {
    for (const p of PROTECTED) expect([p, isSelfConfigPath(join(root, p))]).toEqual([p, false]);
  });

  test("build asks and the gateway names the class", () => {
    for (const p of PROTECTED) {
      const v = write(p);
      expect([p, v.verdict, v.verdict === "deny" ? null : v.effectiveEffectClass]).toEqual([p, "ask", "self_config"]);
    }
  });

  test("an allow rule for write_file does not cover them", () => {
    expect(write("uv.toml", ["write_file"]).verdict).toBe("ask");
  });
});
