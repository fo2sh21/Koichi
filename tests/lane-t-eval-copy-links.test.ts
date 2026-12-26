import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runSkillsTestCommand } from "../src/runtime/skills-test-cmd.ts";
import { baseEval, capture, cleanupRoots, setup, withInput } from "./skills-test-fixtures.ts";

afterEach(cleanupRoots);

describe("skills test copies leave out hard links to evals files", () => {
  test("hard links to evals/evals.json and to a file under evals/fixtures are not copied, while other hard links are", async () => {
    const scenario = setup("user", [baseEval()]);
    withInput(scenario);
    const fixtures = join(scenario.skillDir, "evals", "fixtures");
    mkdirSync(fixtures, { recursive: true });
    const fixtureFile = join(fixtures, "input.txt");
    writeFileSync(fixtureFile, "fixture expected answer", "utf8");
    linkSync(join(scenario.skillDir, "evals", "evals.json"), join(scenario.skillDir, "hint.txt"));
    linkSync(fixtureFile, join(scenario.skillDir, "nested-hint.txt"));
    writeFileSync(join(scenario.skillDir, "note-a.txt"), "shared note", "utf8");
    linkSync(join(scenario.skillDir, "note-a.txt"), join(scenario.skillDir, "note-b.txt"));

    const { io } = capture();
    let copied = "";
    let sawSkill = false;
    let sawInput = false;
    let sawEvalsFolder = true;
    let sawUnrelatedA = false;
    let sawUnrelatedB = false;
    let unrelatedContent = "";
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async (req) => {
          if (req.withSkill) {
            copied = join(req.skillsHome, ".agents", "skills", "demo");
            sawSkill = existsSync(join(copied, "SKILL.md"));
            sawInput = existsSync(join(copied, "input.txt"));
            sawEvalsFolder = existsSync(join(copied, "evals"));
            sawUnrelatedA = existsSync(join(copied, "note-a.txt"));
            sawUnrelatedB = existsSync(join(copied, "note-b.txt"));
            if (sawUnrelatedA && sawUnrelatedB) {
              unrelatedContent = `${readFileSync(join(copied, "note-a.txt"), "utf8")}|${readFileSync(join(copied, "note-b.txt"), "utf8")}`;
            }
          }
          return { ok: true, answer: "The demo is done", tokens: 1, costUsd: 0 };
        },
        judge: async () => ({ verdict: "yes", quote: "done" }),
      },
    });
    expect(res.exitCode).toBe(0);
    expect(sawSkill).toBe(true);
    expect(sawInput).toBe(true);
    expect(sawEvalsFolder).toBe(false);
    expect(existsSync(join(copied, "hint.txt"))).toBe(false);
    expect(existsSync(join(copied, "nested-hint.txt"))).toBe(false);
    expect(sawUnrelatedA).toBe(true);
    expect(sawUnrelatedB).toBe(true);
    expect(unrelatedContent).toBe("shared note|shared note");
  });
});
