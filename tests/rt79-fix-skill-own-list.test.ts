import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent, openLog } from "../src/core/event-log.ts";
import { skillListEntries } from "../src/graph/engine/skill-entries.ts";
import type { RunContext } from "../src/graph/engine/run-context.ts";
import { OPENCODE_GO } from "../src/providers/profiles.ts";
import { skillListText } from "../src/skills/list.ts";
import type { Skill } from "../src/skills/types.ts";
import { SkillSet } from "../src/skills/skill-set.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import type { ToolContext } from "../src/tools/contracts.ts";
import { defaultRegistry } from "../src/tools/registry.ts";
import { SKILL_LIST_WINDOW_TOKENS, skillTool } from "../src/tools/skill.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const roots: string[] = [];

function writeSkill(placeDir: string, name: string, description: string): void {
  const dir = join(placeDir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\nBody.\n`,
    "utf8",
  );
}

function saveCleanChecks(set: SkillSet, state: string): void {
  const checks = set
    .all()
    .filter((skill) => skill.layer === "project")
    .map((skill) => ({ hash: skill.hash, outcome: "clean", findings: [], model: "m", at: NOW }));
  writeFileSync(join(state, "skill-checks.json"), JSON.stringify({ version: 1, checks, pairs: [] }), "utf8");
  set.refresh();
}

function makeLargeSet() {
  const base = mkdtempSync(join(tmpdir(), "rt79-fix-skill-own-"));
  roots.push(base);
  const home = join(base, "home");
  const project = join(base, "project");
  const state = join(base, "state");
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeSkill(join(home, ".agents", "skills"), "zz-own", "Own skill description");
  const names: string[] = [];
  for (let i = 0; i < 300; i++) {
    const name = `aa-${String(i).padStart(3, "0")}-${"x".repeat(57)}`;
    names.push(name);
    const place = i < 150 ? join(project, ".agents", "skills") : join(project, ".claude", "skills");
    writeSkill(place, name, `Project skill ${i} description`);
  }
  const set = new SkillSet({
    home,
    projectRoot: project,
    projectTrusted: true,
    stateDir: state,
    attended: true,
    toolNames: new Set(["skill"]),
    isApproved: () => false,
  });
  saveCleanChecks(set, state);
  const opens = new Map<string, number>();
  for (const name of names) opens.set(name, 5);
  return { base, home, project, state, set, names, opens };
}

function makeSmallProjectSet() {
  const base = mkdtempSync(join(tmpdir(), "rt79-fix-skill-own-plain-"));
  roots.push(base);
  const project = join(base, "project");
  const state = join(base, "state");
  mkdirSync(project, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeSkill(join(project, ".agents", "skills"), "aa-000", "First project skill");
  writeSkill(join(project, ".agents", "skills"), "aa-001", "Second project skill");
  writeSkill(join(project, ".agents", "skills"), "aa-002", "Third project skill");
  const set = new SkillSet({
    projectRoot: project,
    projectTrusted: true,
    stateDir: state,
    attended: true,
    toolNames: new Set(["skill"]),
    isApproved: () => false,
  });
  saveCleanChecks(set, state);
  return { project, state, set };
}

function listFromSkillTool(set: SkillSet, project: string, opens: ReadonlyMap<string, number>): string {
  const ctx = {
    projectRoot: project,
    skills: set,
    touchedPaths: [],
    skillOpens: opens,
  } as unknown as ToolContext;
  return skillTool.run({}, ctx) as string;
}

function listFromEntries(set: SkillSet, project: string, state: string, runId: string): string {
  const db = openLog(":memory:");
  try {
    db.query("INSERT INTO runs (id, status, created_at) VALUES (?, 'running', ?)").run(runId, NOW);
    for (const name of set.all().map((s) => s.name).filter((n) => n.startsWith("aa-")).slice(0, 50)) {
      appendEvent(db, runId, "skill.opened", { name, hash: set.skill(name)!.hash, who: "model" }, { actor: "kernel" });
    }
    const reg = defaultCatalog().withSkill(defaultRegistry(), true);
    const rc = {
      db,
      runId,
      opts: {
        skills: set,
        registry: reg,
        mode: "plan",
        projectRoot: project,
        stateDir: state,
        profile: { ...OPENCODE_GO, passBack: "none", instructionFiles: "off", governor: { effectiveWindow: 4500 } },
      },
    } as unknown as RunContext;
    const entries = skillListEntries(rc, []);
    const item = entries.find((e) => e.item.kind === "tool_result")?.item;
    return item !== undefined && item.kind === "tool_result" ? item.content : "";
  } finally {
    db.close();
  }
}

let large: ReturnType<typeof makeLargeSet>;

beforeAll(() => {
  large = makeLargeSet();
}, 60_000);

afterAll(() => {
  large?.set.close();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("skill tool lists the user's own skill with its description before opened project skills", () => {
  const list = listFromSkillTool(large.set, large.project, large.opens);
  const lines = list.split("\n");
  expect(lines[0]).toBe("<untrusted-skills>");
  expect(lines[1]).toBe("- zz-own: Own skill description");
  const shownProject = lines.filter((line) => line.startsWith("- aa-")).length;
  expect(shownProject).toBeLessThan(300);
  expect(list).toContain(`- zz-own: Own skill description\n`);
  expect(list).toContain(`${300 - shownProject} more skills can be found by searching with the \`skill\` tool.`);

  const plain = makeSmallProjectSet();
  try {
    const opens = new Map<string, number>([["aa-001", 5]]);
    const expected = skillListText({
      skills: plain.set.listable(),
      windowTokens: SKILL_LIST_WINDOW_TOKENS,
      opens,
      pinned: plain.set.pins(),
    });
    expect(listFromSkillTool(plain.set, plain.project, opens)).toBe(expected);
  } finally {
    plain.set.close();
  }
});

test("harness skill list lists the user's own skill with its description before opened project skills", () => {
  const list = listFromEntries(large.set, large.project, large.state, "r-own");
  const lines = list.split("\n");
  expect(lines[0]).toBe("<untrusted-skills>");
  expect(lines[1]).toBe("- zz-own: Own skill description");
  expect(lines.slice(2).filter((line) => line.startsWith("- aa-"))).toHaveLength(0);
  expect(list).toContain("300 more skills can be found by searching with the `skill` tool.");

  const plain = makeSmallProjectSet();
  try {
    const opens = new Map<string, number>([
      ["aa-000", 1],
      ["aa-001", 1],
      ["aa-002", 1],
    ]);
    const expected = skillListText({
      skills: plain.set.listable(),
      windowTokens: 4500,
      opens,
      pinned: plain.set.pins(),
    });
    expect(listFromEntries(plain.set, plain.project, plain.state, "r-plain")).toBe(expected);
  } finally {
    plain.set.close();
  }
});

function plainSkills(prefix: string, count: number, layer: "user" | "project"): Skill[] {
  return Array.from({ length: count }, (_, i) => ({
    name: `${prefix}-${String(i).padStart(3, "0")}`,
    description: "d".repeat(100),
    layer,
    hash: `${prefix}${i}`,
  })) as unknown as Skill[];
}

test("a user with only own skills keeps every name before losing any", () => {
  const skills = plainSkills("own", 40, "user");
  const own = new Set(skills.map((s) => s.name));
  const list = skillListText({ skills, windowTokens: 50_000, own });
  for (const name of own) expect(list).toContain(`- ${name}`);
  expect(list).toBe(skillListText({ skills, windowTokens: 50_000 }));
});

test("project skills never hide an own name when own descriptions alone do not fit", () => {
  const mine = plainSkills("own", 40, "user");
  const theirs = plainSkills("aa", 200, "project");
  const own = new Set(mine.map((s) => s.name));
  const list = skillListText({ skills: [...theirs, ...mine], windowTokens: 50_000, own });
  for (const name of own) expect(list).toContain(`- ${name}`);
  expect(Buffer.byteLength(list)).toBeLessThanOrEqual(1500);
});
