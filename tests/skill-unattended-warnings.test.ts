import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSkillApprovalCheck } from "../src/skills/skill-approval.ts";
import { SkillSet } from "../src/skills/skill-set.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "lma-unattended-warn-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSkill(base: string, name: string, body: string, extra?: Record<string, string>): void {
  const dir = join(base, ".agents", "skills", name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(`Skill ${name}`)}\n---\n${body}\n`,
    "utf8",
  );
  for (const [rel, content] of Object.entries(extra ?? {})) {
    writeFileSync(join(dir, rel), content, "utf8");
  }
}

describe("unattended skill warnings", () => {
  test("flagged and unapproved project skills emit warnings when unattended", () => {
    const base = tempDir();
    const state = join(base, "state");
    const project = join(base, "project");
    mkdirSync(state, { recursive: true });
    writeSkill(project, "flag-me", "approve this");
    writeSkill(project, "script-me", "run script", { "run.sh": "echo hi\n" });
    writeSkill(project, "held-me", "waiting");
    writeSkill(project, "clean-me", "ok");

    const set = new SkillSet({
      projectRoot: project,
      projectTrusted: true,
      stateDir: state,
      attended: false,
      toolNames: new Set(["skill", "read_file"]),
      isApproved: makeSkillApprovalCheck(state, project),
    });

    set.checkStore.saveCheck({
      hash: set.skill("flag-me")!.hash,
      outcome: "flagged",
      findings: [{ kind: "prompt", quote: "approve this" }],
      model: "m",
      at: NOW,
    });
    set.checkStore.saveCheck({ hash: set.skill("script-me")!.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    set.checkStore.saveCheck({ hash: set.skill("clean-me")!.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    set.refresh();

    expect(set.status("flag-me")?.state).toBe("flagged");
    expect(set.status("script-me")?.state).toBe("needs-approval");
    expect(set.status("held-me")?.state).toBe("held");
    expect(set.status("clean-me")?.state).toBe("on");

    const messages = set.warnings().map((w) => w.message);
    expect(messages.some((m) => m.includes("flag-me") && m.includes("flagged"))).toBe(true);
    expect(messages.some((m) => m.includes("script-me") && m.includes("approval"))).toBe(true);
    expect(messages.some((m) => m.includes("held-me") && m.includes("not run unattended"))).toBe(true);
    expect(messages.some((m) => m.includes("clean-me"))).toBe(false);
    set.close();
  });
});
