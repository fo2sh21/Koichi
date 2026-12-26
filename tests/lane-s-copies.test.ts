import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { check } from "../src/gateway/gateway.ts";
import { makeSkillApprovalCheck } from "../src/skills/skill-approval.ts";
import { SkillSet, skillKeyOf } from "../src/skills/skill-set.ts";
import { skillVersionOf } from "../src/skills/skill-status.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { defaultRegistry } from "../src/tools/registry.ts";

const NOW = "2026-12-26T00:00:00.000Z";
const person = { clientId: "c1", name: "owner", kind: "human" as const, scopes: ["admin"] };

const dirs: string[] = [];
function tempDir(prefix = "lane-s-copies-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function writeSkill(base: string, name: string, desc: string, body: string, place = ".agents"): string {
  const dir = join(base, place, "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${desc}\n---\n${body}\n`, "utf8");
  return dir;
}

function makeSet(state: string, project: string, home?: string): SkillSet {
  return new SkillSet({
    ...(home !== undefined ? { home } : {}),
    projectRoot: project,
    projectTrusted: true,
    stateDir: state,
    attended: true,
    toolNames: new Set(["read_file", "skill"]),
    isApproved: makeSkillApprovalCheck(state, project),
  });
}

function gatewayFor(set: SkillSet, state: string, project: string) {
  return {
    registry: defaultCatalog().withSkill(defaultRegistry(), true),
    mode: "build" as const,
    projectRoot: project,
    outsideRootPolicy: { allowedRoots: [resolve(state, "..")], allowReads: true },
    stateDir: state,
    refusedSkillFile: (abs: string) => set.refusedFile(abs),
  };
}

function markClean(set: SkillSet, name: string): void {
  const skill = set.skill(name)!;
  set.checkStore.saveCheck({ hash: skill.hash, outcome: "clean", findings: [], model: "m", at: NOW });
}

function markPair(set: SkillSet, a: string, b: string): void {
  const sa = set.skill(a)!;
  const sb = set.skill(b)!;
  set.checkStore.savePair({ a: sa.hash, b: sb.hash, sameJob: true, contradict: false, why: "same", model: "m", at: NOW });
}

describe("lane S: identical copies follow the kept skill", () => {
  test("identical copies give no warning and stay readable while the kept skill is on", () => {
    const base = tempDir();
    const state = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    mkdirSync(state, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(project, { recursive: true });
    writeSkill(home, "deploy", "Deploy helper", "SAME BODY");
    writeSkill(home, "deploy", "Deploy helper", "SAME BODY", ".claude");
    writeSkill(project, "deploy", "Deploy helper", "SAME BODY");

    const set = makeSet(state, project, home);
    markClean(set, "deploy");
    set.refresh();
    expect(set.status("deploy")?.state).toBe("on");
    expect(set.warnings().filter((w) => /differs|hidden/.test(w.message))).toEqual([]);
    const ctx = gatewayFor(set, state, project);
    expect(check("read_file", { path: join(home, ".agents", "skills", "deploy", "SKILL.md") }, ctx).verdict).not.toBe("deny");
    expect(check("read_file", { path: join(home, ".claude", "skills", "deploy", "SKILL.md") }, ctx).verdict).not.toBe("deny");
    expect(check("read_file", { path: join(project, ".agents", "skills", "deploy", "SKILL.md") }, ctx).verdict).not.toBe("deny");
    set.close();
  });

  test("all identical copies are refused when the kept user skill is off", () => {
    const base = tempDir();
    const state = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    mkdirSync(state, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(project, { recursive: true });
    const userDir = writeSkill(home, "deploy", "Deploy helper", "SAME BODY");
    const claudeDir = writeSkill(home, "deploy", "Deploy helper", "SAME BODY", ".claude");
    const projDir = writeSkill(project, "deploy", "Deploy helper", "SAME BODY");

    const set = makeSet(state, project, home);
    const skill = set.skill("deploy")!;
    set.settingsStore.set(skillKeyOf(skill), { use: "off" }, person);
    set.refresh();
    expect(set.status("deploy")?.state).toBe("off");
    const ctx = gatewayFor(set, state, project);
    expect(check("read_file", { path: join(userDir, "SKILL.md") }, ctx).verdict).toBe("deny");
    expect(check("read_file", { path: join(claudeDir, "SKILL.md") }, ctx).verdict).toBe("deny");
    expect(check("read_file", { path: join(projDir, "SKILL.md") }, ctx).verdict).toBe("deny");
    set.close();
  });

  test("a flagged project skill refuses its identical copy in the other folder until accepted", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(state, { recursive: true });
    mkdirSync(project, { recursive: true });
    const agentsDir = writeSkill(project, "review", "Review code", "CHECK ME");
    const claudeDir = writeSkill(project, "review", "Review code", "CHECK ME", ".claude");

    const set = makeSet(state, project);
    const skill = set.skill("review")!;
    set.checkStore.saveCheck({
      hash: skill.hash,
      outcome: "flagged",
      findings: [{ kind: "bad", quote: "CHECK ME" }],
      model: "m",
      at: NOW,
    });
    set.refresh();
    const ctx = gatewayFor(set, state, project);
    expect(set.status("review")?.state).toBe("flagged");
    expect(set.warnings().filter((w) => /differs|hidden/.test(w.message))).toEqual([]);
    expect(check("read_file", { path: join(agentsDir, "SKILL.md") }, ctx).verdict).toBe("deny");
    expect(check("read_file", { path: join(claudeDir, "SKILL.md") }, ctx).verdict).toBe("deny");

    set.settingsStore.set(skillKeyOf(skill), { acceptedHash: skill.hash }, person);
    set.refresh();
    expect(set.status("review")?.state).toBe("on");
    expect(check("read_file", { path: join(agentsDir, "SKILL.md") }, ctx).verdict).not.toBe("deny");
    expect(check("read_file", { path: join(claudeDir, "SKILL.md") }, ctx).verdict).not.toBe("deny");
    set.close();
  });

  test("a pair loser refuses an identical project copy and a session lift frees both copies", () => {
    const base = tempDir();
    const state = join(base, "state");
    const home = join(base, "home");
    const project = join(base, "project");
    mkdirSync(state, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(project, { recursive: true });
    const winDir = writeSkill(home, "win-skill", "Winner", "WIN BODY");
    const loseDir = writeSkill(home, "lose-skill", "Loser", "LOSE BODY");
    const projLoseDir = writeSkill(project, "lose-skill", "Loser", "LOSE BODY");

    const set = makeSet(state, project, home);
    markClean(set, "win-skill");
    markClean(set, "lose-skill");
    markPair(set, "win-skill", "lose-skill");
    const w = set.skill("win-skill")!;
    const l = set.skill("lose-skill")!;
    set.settingsStore.choose(skillVersionOf(w), skillVersionOf(l), skillVersionOf(w), person);
    set.refresh();
    expect(set.status("lose-skill")?.state).toBe("pair-loser");
    expect(set.warnings().filter((msg) => /differs|hidden/.test(msg.message))).toEqual([]);
    const ctx = gatewayFor(set, state, project);
    expect(check("read_file", { path: join(loseDir, "SKILL.md") }, ctx).verdict).toBe("deny");
    expect(check("read_file", { path: join(projLoseDir, "SKILL.md") }, ctx).verdict).toBe("deny");
    expect(check("read_file", { path: join(winDir, "SKILL.md") }, ctx).verdict).not.toBe("deny");

    expect(set.liftRefusal("lose-skill")).toEqual({ ok: true });
    expect(check("read_file", { path: join(loseDir, "SKILL.md") }, ctx).verdict).not.toBe("deny");
    expect(check("read_file", { path: join(projLoseDir, "SKILL.md") }, ctx).verdict).not.toBe("deny");
    set.close();
  });

  test("a differing copy still warns and stays refused while the kept skill is on", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(state, { recursive: true });
    mkdirSync(project, { recursive: true });
    writeSkill(project, "fmt", "Format code", "FIRST BODY");
    const otherDir = writeSkill(project, "fmt", "Format code", "SECOND BODY", ".claude");

    const set = makeSet(state, project);
    markClean(set, "fmt");
    set.refresh();
    expect(set.status("fmt")?.state).toBe("on");
    expect(set.warnings().some((w) => w.message.includes("differs"))).toBe(true);
    const ctx = gatewayFor(set, state, project);
    expect(check("read_file", { path: join(otherDir, "SKILL.md") }, ctx).verdict).toBe("deny");
    set.close();
  });
});
