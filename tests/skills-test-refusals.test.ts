import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { OutsideApprovals } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { runSkillsTestCommand } from "../src/runtime/skills-test-cmd.ts";
import { openSkillSet, SKILLS_HOME_ENV } from "../src/runtime/skills-home.ts";
import { skillOutsideItem } from "../src/skills/skill-approval.ts";
import { skillKeyOf } from "../src/skills/skill-set.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { baseEval, capture, cleanupRoots, NOW, person, setup, withInput, type Scenario } from "./skills-test-fixtures.ts";

afterEach(cleanupRoots);

function openSet(scenario: Scenario) {
  return openSkillSet({
    stateDir: scenario.stateDir,
    projectRoot: scenario.projectRoot,
    attended: false,
    toolNames: new Set(defaultCatalog().base.tools.keys()),
  });
}

describe("skills test refusals and approvals", () => {
  test("refuses an unknown skill and a flagged skill without running or approving anything", async () => {
    const scenario = setup("user", [baseEval()]);
    withInput(scenario);
    let calls = 0;
    const deps = {
      runAgent: async () => {
        calls++;
        return { ok: true, answer: "done", tokens: 1, costUsd: 0 };
      },
      judge: async () => ({ verdict: "yes" as const, quote: "" }),
    };
    const missing = await runSkillsTestCommand(["missing", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io: capture().io,
      deps,
    });
    expect(missing.exitCode).toBe(3);

    process.env[SKILLS_HOME_ENV] = scenario.homeDir;
    const set = openSet(scenario);
    const skill = set.skill("demo")!;
    set.checkStore.saveCheck({
      hash: skill.hash,
      outcome: "flagged",
      findings: [{ kind: "x", quote: "y" }],
      model: "m",
      at: NOW,
    });
    set.close();
    const flagged = capture();
    const refused = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io: flagged.io,
      deps,
    });
    expect(refused.exitCode).toBe(3);
    expect(flagged.err.join("")).toContain('skill "demo" is not usable');
    expect(flagged.err.join("")).toContain("was flagged by check");
    expect(calls).toBe(0);
  });

  test("a flagged skill accepted for this hash is allowed", async () => {
    const scenario = setup("user", [baseEval()]);
    withInput(scenario);
    process.env[SKILLS_HOME_ENV] = scenario.homeDir;
    const set = openSet(scenario);
    const skill = set.skill("demo")!;
    set.checkStore.saveCheck({
      hash: skill.hash,
      outcome: "flagged",
      findings: [{ kind: "x", quote: "y" }],
      model: "m",
      at: NOW,
    });
    set.settingsStore.set(skillKeyOf(skill), { acceptedHash: skill.hash }, person);
    set.close();
    const { io, out } = capture();
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async () => ({ ok: true, answer: "The demo is done", tokens: 1, costUsd: 0 }),
        judge: async () => ({ verdict: "yes", quote: "done" }),
      },
    });
    expect(res.exitCode).toBe(0);
    expect(out.join("")).toContain("1/1 (100%)");
  });

  test("project skill needs trust, a clean check and approval for scripts before it is tested", async () => {
    const scenario = setup("project", [baseEval()], { extra: { "scripts/run.txt": "echo hi" } });
    withInput(scenario);
    let calls = 0;
    const deps = {
      runAgent: async () => {
        calls++;
        return { ok: true, answer: "The demo is done", tokens: 1, costUsd: 0 };
      },
      judge: async () => ({ verdict: "yes" as const, quote: "done" }),
    };
    // Not approved and not checked: refuse, and the command does not approve it.
    const first = capture();
    const refused = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io: first.io,
      deps,
    });
    expect(refused.exitCode).toBe(3);
    expect(first.err.join("")).toContain('skill "demo" is not usable');
    expect(calls).toBe(0);
    expect(existsSync(join(scenario.stateDir, "outside-approvals.json"))).toBe(false);

    // A saved clean check alone is not enough for scripts.
    const set = openSet(scenario);
    const skill = set.skill("demo")!;
    set.checkStore.saveCheck({ hash: skill.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    set.close();
    const second = capture();
    const stillRefused = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io: second.io,
      deps,
    });
    expect(stillRefused.exitCode).toBe(3);
    expect(second.err.join("")).toContain("needs approval");
    expect(calls).toBe(0);
  });

  test("an untrusted project skill is not found or run", async () => {
    const scenario = setup("project", [baseEval()]);
    withInput(scenario);
    const untrustedState = join(scenario.stateDir, "..", "untrusted-state");
    const { io, err } = capture();
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: untrustedState,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async () => {
          throw new Error("must not run");
        },
        judge: async () => ({ verdict: "yes", quote: "" }),
      },
    });
    expect(res.exitCode).toBe(3);
    expect(err.join("")).toContain('unknown skill "demo"');
  });

  test("a trusted, approved project skill with a saved clean check runs", async () => {
    const scenario = setup("project", [baseEval()]);
    withInput(scenario);
    const set = openSet(scenario);
    const skill = set.skill("demo")!;
    set.checkStore.saveCheck({ hash: skill.hash, outcome: "clean", findings: [], model: "m", at: NOW });
    set.close();
    const item = skillOutsideItem(skill, scenario.projectRoot)!;
    const seen = inspectItem(item, { projectRoot: scenario.projectRoot });
    new OutsideApprovals(scenario.stateDir).approve(item, seen, person);
    const { io, out } = capture();
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async () => ({ ok: true, answer: "The demo is done", tokens: 2, costUsd: 0.0005 }),
        judge: async () => ({ verdict: "yes", quote: "done" }),
      },
    });
    expect(res.exitCode).toBe(0);
    expect(out.join("")).toContain("1/1 (100%)");
  });
});
