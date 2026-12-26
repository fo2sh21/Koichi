import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOperatorConfig, trustProjectConfig } from "../src/config/trust.ts";
import { readConfigFile } from "../src/config/operator.ts";
import { sha256Hex } from "../src/core/state-dir.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function setup(): { state: string; project: string; userPath: string; projectPath: string } {
  const base = mkdtempSync(join(tmpdir(), "rt72o-config-"));
  dirs.push(base);
  const state = join(base, "state");
  const project = join(base, "project");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(project, ".koichi"), { recursive: true });
  return { state, project, userPath: join(base, "user.json"), projectPath: join(project, ".koichi", "config.json") };
}

function errorOf(fn: () => unknown): string | null {
  try {
    fn();
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

describe("project config skills and guides", () => {
  test("both keys are ignored with one warning whatever their shape", () => {
    const ctx = setup();
    const userConfig = {
      skills: { hint: false },
      guides: { "user-g": { description: "User guide", command: "user-tool", args: [] } },
    };
    writeFileSync(ctx.userPath, JSON.stringify(userConfig), "utf8");
    const shapes: unknown[] = [
      "not-an-object",
      [],
      null,
      42,
      { bad: { description: "", command: "" } },
      { "evil-g": { description: "d", command: "c", env: { A: "b" } } },
    ];
    for (const shape of shapes) {
      writeFileSync(ctx.projectPath, JSON.stringify({ instructions: "from project", guides: shape, skills: shape }), "utf8");
      trustProjectConfig(ctx.state, ctx.project, sha256Hex(JSON.stringify({ instructions: "from project", guides: shape, skills: shape })));
      const loaded = loadOperatorConfig({ stateDir: ctx.state, projectRoot: ctx.project, userPath: ctx.userPath });
      expect(loaded.config).toEqual({
        instructions: "from project",
        skills: { hint: false },
        guides: { "user-g": { description: "User guide", command: "user-tool", args: [] } },
      });
      expect(loaded.warnings.filter((w) => w.includes("skills is only read from the user file, ignored"))).toHaveLength(1);
      expect(loaded.warnings.filter((w) => w.includes("guides is only read from the user file, ignored"))).toHaveLength(1);
      expect(loaded.warnings).toHaveLength(2);
    }
  });

  test("a wrong shape in the user config still stops with the same error", () => {
    const ctx = setup();
    writeFileSync(ctx.projectPath, JSON.stringify({}), "utf8");
    writeFileSync(ctx.userPath, JSON.stringify({ guides: "not-an-object" }), "utf8");
    expect(errorOf(() => loadOperatorConfig({ stateDir: ctx.state, projectRoot: ctx.project, userPath: ctx.userPath }))).toContain("guides must be an object");
    writeFileSync(ctx.userPath, JSON.stringify({ skills: [] }), "utf8");
    expect(errorOf(() => loadOperatorConfig({ stateDir: ctx.state, projectRoot: ctx.project, userPath: ctx.userPath }))).toContain("skills must be an object");
    writeFileSync(ctx.userPath, JSON.stringify({ skills: { hint: "yes" } }), "utf8");
    expect(errorOf(() => loadOperatorConfig({ stateDir: ctx.state, projectRoot: ctx.project, userPath: ctx.userPath }))).toContain("skills.hint must be true or false");
    const userPath = join(ctx.state, "direct.json");
    writeFileSync(userPath, JSON.stringify({ guides: "bad" }), "utf8");
    expect(errorOf(() => readConfigFile(userPath))).toContain("guides must be an object");
  });

  test("other project keys are still checked as before", () => {
    const ctx = setup();
    writeFileSync(ctx.userPath, JSON.stringify({}), "utf8");
    writeFileSync(ctx.projectPath, JSON.stringify({ providers: [] }), "utf8");
    trustProjectConfig(ctx.state, ctx.project, sha256Hex(JSON.stringify({ providers: [] })));
    expect(errorOf(() => loadOperatorConfig({ stateDir: ctx.state, projectRoot: ctx.project, userPath: ctx.userPath }))).toContain("providers must be an object");

    const untrustedText = JSON.stringify({ guides: "bad", skills: 7 });
    writeFileSync(ctx.projectPath, untrustedText, "utf8");
    const untrusted = loadOperatorConfig({ stateDir: ctx.state, projectRoot: join(ctx.project, "unlisted"), userPath: ctx.userPath });
    expect(untrusted.untrustedProject).toBeNull();

    const fresh = setup();
    writeFileSync(fresh.userPath, JSON.stringify({}), "utf8");
    writeFileSync(fresh.projectPath, untrustedText, "utf8");
    const pending = loadOperatorConfig({ stateDir: fresh.state, projectRoot: fresh.project, userPath: fresh.userPath });
    expect(pending.untrustedProject?.text).toBe(untrustedText);
    expect(pending.warnings.filter((w) => w.includes("is only read from the user file, ignored"))).toHaveLength(2);
  });
});
