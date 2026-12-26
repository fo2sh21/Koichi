import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { SkillsListResult } from "../src/protocol/skills.ts";
import { MAX_SKILL_LIST_BYTES, buildSkillReport } from "../src/skills/skill-report.ts";
import type { SkillSet } from "../src/skills/skill-set.ts";
import type { SkillStatus } from "../src/skills/skill-status.ts";
import type { Skill, SkillPair } from "../src/skills/types.ts";

function fakeSet(count: number): SkillSet {
  const skills: Skill[] = [];
  const statuses = new Map<string, SkillStatus>();
  const warnings: { path: string; message: string }[] = [];
  for (let i = 0; i < count; i++) {
    const name = `skill-${String(i).padStart(3, "0")}`;
    const dir = join("groves", "project", ".agents", "skills", name);
    const hash = i.toString(16).padStart(64, "0");
    skills.push({
      name,
      layer: "project",
      dir,
      description: `Description ${"d".repeat(200)}`,
      body: "Body line ".repeat(500),
      raw: "",
      hash,
      textOnly: false,
      manualOnly: false,
      allowedTools: [],
      requiresTools: [],
      paths: [],
    });
    const tools = Array.from({ length: 20 }, (_, k) => `missing_tool_${"x".repeat(40)}_${k}`).join(", ");
    statuses.set(name, {
      name,
      layer: "project",
      dir,
      hash,
      textOnly: false,
      manual: false,
      state: "missing-tool",
      usable: false,
      listable: false,
      unchecked: false,
      lifted: false,
      setting: {},
      check: null,
      reason: `skill "${name}" needs tool ${tools}`,
    });
    warnings.push({ path: join(dir, "SKILL.md"), message: `warning ${"w".repeat(400)}` });
  }
  const pairs: SkillPair[] = [];
  for (let i = 0; i + 1 < count; i += 2) {
    pairs.push({
      a: skills[i]!.hash,
      b: skills[i + 1]!.hash,
      sameJob: true,
      contradict: false,
      why: "w".repeat(400),
      model: "m",
      at: "2026-01-01T00:00:00.000Z",
    });
  }
  const fake = {
    all: () => skills,
    status: (name: string) => statuses.get(name) ?? null,
    statuses: () => [...statuses.values()],
    warnings: () => warnings,
    checkStore: { allPairs: () => pairs },
    settingsStore: { chosen: () => null },
  };
  return fake as unknown as SkillSet;
}

describe("skills.list byte budget", () => {
  test("never exceeds MAX_SKILL_LIST_BYTES with short entries, pairs and warnings, and keeps every name", () => {
    const count = 800;
    const set = fakeSet(count);
    const started = performance.now();
    const res = buildSkillReport(set);
    const elapsed = performance.now() - started;
    const bytes = Buffer.byteLength(JSON.stringify(res), "utf8");
    expect(elapsed).toBeLessThan(5000);
    expect(bytes).toBeLessThanOrEqual(MAX_SKILL_LIST_BYTES);
    expect(res.skills.map((s) => s.name)).toEqual(Array.from({ length: count }, (_, i) => `skill-${String(i).padStart(3, "0")}`));
    expect(res.skills.some((s) => s.omitted === true)).toBe(true);
    expect(res.pairs.length).toBeGreaterThan(0);
    expect(res.warnings.length).toBeGreaterThan(0);
    expect(() => SkillsListResult.parse(res)).not.toThrow();
  });
});
