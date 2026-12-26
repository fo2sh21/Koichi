import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gradeWorkspace } from "../evals/skills/grade.ts";
import {
  buildWorkspace,
  git,
  loadSkills,
  loadSolutions,
  loadTasks,
  writeTree,
} from "../evals/skills/runtime.ts";

const made: string[] = [];
afterAll(() => {
  for (const dir of made) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

function freshWorkspace(task: { id: string; files: Record<string, string> }): string {
  const root = mkdtempSync(join(tmpdir(), "koichi-skill-content-"));
  made.push(root);
  if (task.id === "gitrename") buildWorkspace(root, task.files);
  else writeTree(root, task.files);
  return root;
}

describe("skills eval data", () => {
  test("skills and tasks have the agreed shape", () => {
    const skills = loadSkills();
    const tasks = loadTasks();
    const solutions = loadSolutions();
    expect(skills).toHaveLength(13);
    expect(new Set(skills.map((s) => s.name)).size).toBe(13);
    for (const skill of skills) {
      expect(skill.name).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(skill.description.length).toBeGreaterThan(0);
      expect(skill.description.length).toBeLessThanOrEqual(200);
      expect(skill.description).not.toContain(":");
      expect(skill.body.length).toBeGreaterThan(40);
    }
    const partners = skills.filter((s) => s.pairWith !== undefined);
    expect(partners).toHaveLength(1);
    const partner = partners[0]!;
    const names = new Set(skills.map((s) => s.name));
    expect(names.has(partner.pairWith!)).toBe(true);
    expect(partner.name).not.toBe(partner.pairWith);

    expect(tasks).toHaveLength(20);
    expect(new Set(tasks.map((t) => t.id)).size).toBe(20);
    const withSkill = tasks.filter((t) => t.skill !== null);
    const withoutSkill = tasks.filter((t) => t.skill === null);
    expect(withSkill).toHaveLength(10);
    expect(withoutSkill).toHaveLength(10);
    expect(withSkill.every((t) => t.row1)).toBe(true);
    expect(withoutSkill.every((t) => !t.row1)).toBe(true);
    const usedSkills = new Set(withSkill.map((t) => t.skill!));
    expect(usedSkills.size).toBe(10);
    for (const name of usedSkills) {
      expect(names.has(name)).toBe(true);
      expect(name).not.toBe(partner.name);
    }
    expect(Object.keys(solutions).sort()).toEqual(tasks.map((t) => t.id).sort());
    for (const task of tasks) {
      const count = Object.keys(task.files).length;
      expect(count).toBeGreaterThanOrEqual(2);
      expect(count).toBeLessThanOrEqual(6);
      expect(task.check.length).toBeGreaterThan(0);
      expect(task.prompt.toLowerCase()).not.toContain("use the skill");
      for (const skill of skills) expect(task.prompt.toLowerCase()).not.toContain(skill.name);
      for (const check of task.check) {
        if (check.kind === "cmd") expect(["bun", "git"]).toContain(check.argv[0]);
        if (check.kind === "matches" || check.kind === "notMatches") new RegExp(check.pattern, check.flags ?? "m");
      }
    }
  });

  test("every untouched project fails and every worked solution passes", async () => {
    const tasks = loadTasks();
    const solutions = loadSolutions();
    const problems: string[] = [];
    for (const task of tasks) {
      const untouched = freshWorkspace(task);
      const before = await gradeWorkspace(untouched, task.check);
      if (before.pass) problems.push(`${task.id}: untouched project passed ${before.passed}/${before.total}`);

      const solved = freshWorkspace(task);
      const solution = solutions[task.id]!;
      if (solution.files !== undefined) writeTree(solved, solution.files);
      for (const rel of solution.delete ?? []) rmSync(join(solved, ...rel.split("/")), { force: true });
      if (solution.commit !== undefined) {
        const added = git(solved, ["add", "-A"]);
        const committed = git(solved, [
          "-c",
          "user.name=Eval Bot",
          "-c",
          "user.email=eval@example.invalid",
          "commit",
          "-q",
          "-m",
          solution.commit.message,
        ]);
        if (added.exitCode !== 0 || committed.exitCode !== 0) {
          problems.push(`${task.id}: solution commit failed: ${committed.stderr.trim()}`);
          continue;
        }
      }
      const after = await gradeWorkspace(solved, task.check);
      if (!after.pass) {
        const detail = after.results.filter((r) => !r.ok).map((r) => `#${r.index + 1} ${r.kind}: ${r.detail ?? "failed"}`);
        problems.push(`${task.id}: solution failed checks ${detail.join("; ")}`);
      }
    }
    expect(problems).toEqual([]);
  }, 60_000);
});
