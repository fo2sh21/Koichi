import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustedFoldersPath, trustFolder } from "../src/config/folder-trust.ts";
import { openSkillSet } from "../src/runtime/skills-home.ts";
import { makeSkillApprovalCheck } from "../src/skills/skill-approval.ts";
import { SkillSet } from "../src/skills/skill-set.ts";

const roots: string[] = [];
const NOW = "2026-01-01T00:00:00.000Z";

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch() {
  const base = mkdtempSync(join(tmpdir(), "lane-r-open-trust-"));
  roots.push(base);
  const state = join(base, "state");
  const home = join(base, "home");
  const project = join(base, "project");
  for (const dir of [state, home, project]) mkdirSync(dir, { recursive: true });
  return { state, home, project };
}

function writeSkill(base: string, name: string, body: string): void {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${JSON.stringify(name)}\ndescription: "Help"\n---\n${body}\n`, "utf8");
}

function markClean(set: SkillSet, name: string): void {
  const skill = set.skill(name)!;
  set.checkStore.saveCheck({ hash: skill.hash, outcome: "clean", findings: [], model: "m", at: NOW });
  set.refresh();
}

describe("lane r opening a project skill checks current trust", () => {
  test("open refuses a project skill as soon as its folder is no longer trusted", () => {
    const { state, home, project } = scratch();
    writeSkill(home, "user-one", "user body");
    writeSkill(project, "proj-one", "project body");
    let trusted = true;
    const set = new SkillSet({
      home,
      projectRoot: project,
      projectTrusted: () => trusted,
      stateDir: state,
      attended: true,
      toolNames: new Set(["skill"]),
      isApproved: makeSkillApprovalCheck(state, project),
    });
    try {
      markClean(set, "proj-one");
      expect(set.open("proj-one", undefined, "model").ok).toBe(true);
      trusted = false;
      const refused = set.open("proj-one", undefined, "model");
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.reason).toContain("not trusted");
      expect(set.skill("proj-one")).toBeUndefined();
      expect(set.open("user-one", undefined, "model").ok).toBe(true);
      trusted = true;
      set.refresh();
      expect(set.open("proj-one", undefined, "model").ok).toBe(true);
    } finally {
      set.close();
    }
  });

  test("trust by folder config is read through the same check refresh uses", () => {
    const { state, home, project } = scratch();
    writeSkill(project, "proj-two", "project body");
    trustFolder(state, project);
    const set = openSkillSet({ stateDir: state, projectRoot: project, attended: true, toolNames: new Set(["skill"]) });
    try {
      markClean(set, "proj-two");
      expect(set.open("proj-two", undefined, "model").ok).toBe(true);
      writeFileSync(trustedFoldersPath(state), "{}\n", "utf8");
      const refused = set.open("proj-two", undefined, "model");
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.reason).toBe("project folder is not trusted");
    } finally {
      set.close();
    }
  });
});
