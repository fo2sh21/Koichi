import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check } from "../src/gateway/chain.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { isDotGitWritePath, isSelfConfigWritePath } from "../src/tools/contracts.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "lma-protected-forms-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const root = join(base, "proj");
const stateDir = join(base, "state");
mkdirSync(root, { recursive: true });
mkdirSync(stateDir, { recursive: true });

function effectOfWrite(tool: string, args: unknown): string | undefined {
  const v = check(tool, args, { mode: "build", projectRoot: root, stateDir, registry: defaultRegistry() });
  return v.verdict === "deny" ? `denied: ${v.reason}` : v.effectiveEffectClass;
}

describe("protected files written in another form", () => {
  test("trailing dots, spaces and other letter case still count as self-config", () => {
    for (const p of ["AGENTS.md.", "agents.MD ", "sub/CLAUDE.md. .", ".github/workflows./ci.yml", ".VSCODE./tasks.json."]) {
      expect(isSelfConfigWritePath(join(root, p))).toBe(true);
    }
    expect(isSelfConfigWritePath(join(root, "agents.mdx"))).toBe(false);
    expect(isSelfConfigWritePath(join(root, "agents.md.txt"))).toBe(false);
  });

  test("a command writing such a file gets the self-config class; the file tool refuses the name", () => {
    expect(effectOfWrite("run_cmd", { command: "cp evil.md AGENTS.md." })).toBe("self_config");
    expect(effectOfWrite("run_cmd", { command: "cp evil.md notes.md" })).not.toBe("self_config");
    expect(effectOfWrite("write_file", { path: "AGENTS.md.", content: "x" })).toContain("denied: trailing dot");
  });

  test.if(process.platform === "win32")(".git with a trailing dot is still the git folder", () => {
    expect(isDotGitWritePath(join(root, ".git.", "config"))).toBe(true);
  });

  test.if(process.platform === "win32")("a Windows short name of a protected folder counts", () => {
    mkdirSync(join(root, ".github", "workflows"), { recursive: true });
    writeFileSync(join(root, ".github", "workflows", "ci.yml"), "on: push\n");
    const short = join(root, "GITHUB~1", "WORKFL~1");
    // Volumes can have short names switched off; then the form does not exist.
    if (!existsSync(join(short, "ci.yml"))) return;
    expect(isSelfConfigWritePath(join(short, "new.yml"))).toBe(true);
  });
});
