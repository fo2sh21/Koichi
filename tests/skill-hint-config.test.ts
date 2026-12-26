import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSkillsConfig } from "../src/config/operator.ts";
import { loadOperatorConfig, trustProjectConfig } from "../src/config/trust.ts";
import { sha256Hex } from "../src/core/state-dir.ts";

const roots: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "skill-hint-config-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("skills.hint config", () => {
  test("accepts true and false, rejects other values", () => {
    expect(resolveSkillsConfig({ hint: true })).toEqual({ hint: true });
    expect(resolveSkillsConfig({ hint: false })).toEqual({ hint: false });
    expect(() => resolveSkillsConfig({ hint: "yes" })).toThrow("skills.hint must be true or false");
    expect(() => resolveSkillsConfig({ hint: 1 })).toThrow("skills.hint must be true or false");
  });

  test("is read from user config and ignored with a warning in a trusted project config", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    const userPath = join(base, "user-config.json");
    mkdirSync(join(project, ".koichi"), { recursive: true });
    writeFileSync(userPath, JSON.stringify({ skills: { hint: true } }), "utf8");
    const projText = JSON.stringify({ skills: { hint: false } });
    writeFileSync(join(project, ".koichi", "config.json"), projText, "utf8");
    trustProjectConfig(state, project, sha256Hex(projText));
    const loaded = loadOperatorConfig({ stateDir: state, projectRoot: project, userPath });
    expect(loaded.config.skills).toEqual({ hint: true });
    expect(loaded.warnings.some((w) => w.includes("skills is only read from the user file"))).toBe(true);
  });
});
