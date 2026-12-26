import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import { OutsideApprovals, type Approver } from "../src/outside/approvals.ts";
import { inspectItem } from "../src/outside/inspect.ts";
import { skillOutsideItem } from "../src/skills/skill-approval.ts";
import { defaultCatalog } from "../src/tools/catalog.ts";
import { runSkillsTestCommand, type AgentRunRequest, type SkillsTestIO } from "../src/runtime/skills-test-cmd.ts";
import { openSkillSet, SKILLS_HOME_ENV } from "../src/runtime/skills-home.ts";
import { skillKeyOf } from "../src/skills/skill-set.ts";
import type { JudgeInput } from "../src/skills/test-judge.ts";

const roots: string[] = [];
const prevSkillsHome = process.env[SKILLS_HOME_ENV];
const person: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
const NOW = "2026-01-01T00:00:00.000Z";

afterEach(() => {
  if (prevSkillsHome === undefined) delete process.env[SKILLS_HOME_ENV];
  else process.env[SKILLS_HOME_ENV] = prevSkillsHome;
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function capture(confirmAnswer = true): { io: SkillsTestIO; out: string[]; err: string[]; questions: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const questions: string[] = [];
  return {
    out,
    err,
    questions,
    io: {
      stdout: (s) => out.push(s),
      stdoutText: () => out.join(""),
      stderr: (s) => err.push(s),
      confirm: async (q) => {
        questions.push(q);
        return confirmAnswer;
      },
    } as SkillsTestIO,
  };
}

interface Scenario {
  stateDir: string;
  projectRoot: string;
  homeDir: string;
  skillDir: string;
}

interface EvalSpec {
  id: string;
  prompt: string;
  expected_output: string;
  files: string[];
  expectations: string[];
}

function writeSkillFiles(dir: string, name: string, body: string, extra?: Record<string, string>): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "SKILL.md"),
    `---\nname: ${name}\ndescription: Does demo work\n---\n${body}\n`,
    "utf8",
  );
  for (const [rel, content] of Object.entries(extra ?? {})) {
    const abs = join(dir, ...rel.split("/"));
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
}

function setup(
  kind: "user" | "project",
  evals: EvalSpec[],
  opts?: { extra?: Record<string, string>; body?: string; name?: string },
): Scenario {
  const base = tempDir("skills-test-cmd-");
  const stateDir = join(base, "state");
  const projectRoot = join(base, "project");
  const homeDir = join(base, "home");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(projectRoot, { recursive: true });
  mkdirSync(homeDir, { recursive: true });
  const name = opts?.name ?? "demo";
  const skillDir =
    kind === "user" ? join(homeDir, ".agents", "skills", name) : join(projectRoot, ".agents", "skills", name);
  writeSkillFiles(skillDir, name, opts?.body ?? "Follow the demo instructions.", {
    ...(opts?.extra ?? {}),
    "evals/evals.json": JSON.stringify({
      skill_name: name,
      evals,
    }),
  });
  if (kind === "user") process.env[SKILLS_HOME_ENV] = homeDir;
  else {
    delete process.env[SKILLS_HOME_ENV];
    trustFolder(stateDir, projectRoot);
  }
  return { stateDir, projectRoot, homeDir, skillDir };
}

function baseEval(id = "one"): EvalSpec {
  return {
    id,
    prompt: "Do the demo",
    expected_output: "The demo is done",
    files: ["input.txt"],
    expectations: ["The answer says the demo is done"],
  };
}

function withInput(scenario: Scenario, content = "hello input"): void {
  writeFileSync(join(scenario.skillDir, "input.txt"), content, "utf8");
}

describe("skills test command", () => {
  test("runs each case with and without the skill in fresh temp copies and prints the table", async () => {
    const evals = [baseEval("one"), { ...baseEval("two"), prompt: "Do demo again" }];
    const scenario = setup("user", evals);
    withInput(scenario);
    const { io, out, err, questions } = capture();
    const runs: { req: AgentRunRequest; file: string; hadSkill: boolean }[] = [];
    let judgeCalls = 0;
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async (req) => {
          const filePath = join(req.projectDir, "input.txt");
          const hadSkill = existsSync(join(req.skillsHome, ".agents", "skills", "demo", "SKILL.md"));
          const fileBefore = readFileSync(filePath, "utf8");
          // Mutate the temp copy; the next run must still see the fresh original.
          writeFileSync(filePath, "mutated", "utf8");
          runs.push({ req, file: fileBefore, hadSkill });
          if (req.withSkill) {
            expect(hadSkill).toBe(true);
            return { ok: true, answer: "The demo is done.", tokens: 120, costUsd: 0.002 };
          }
          expect(hadSkill).toBe(false);
          return { ok: true, answer: "I am not sure.", tokens: 40, costUsd: 0.001 };
        },
        judge: async (input: JudgeInput) => {
          judgeCalls++;
          expect(input.prompt.length).toBeGreaterThan(0);
          expect(input.expectedOutput).toBe("The demo is done");
          expect(input.expectation).toBe("The answer says the demo is done");
          return input.answer.includes("done")
            ? { verdict: "yes", quote: "The demo is done." }
            : { verdict: "no", quote: "I am not sure." };
        },
      },
    });
    expect(res.exitCode).toBe(0);
    expect(questions).toEqual([]);
    expect(runs).toHaveLength(4);
    expect(judgeCalls).toBe(4);
    expect(runs.every((r) => r.file === "hello input")).toBe(true);
    expect(runs.map((r) => r.req.withSkill)).toEqual([true, false, true, false]);
    expect(runs.map((r) => r.hadSkill)).toEqual([true, false, true, false]);
    expect(new Set(runs.map((r) => r.req.projectDir)).size).toBe(4);
    expect(new Set(runs.map((r) => r.req.stateDir)).size).toBe(4);
    expect(runs.every((r) => r.req.projectDir !== scenario.projectRoot)).toBe(true);
    expect(runs.every((r) => r.req.prompt === "Do the demo" || r.req.prompt === "Do demo again")).toBe(true);
    expect(existsSync(join(scenario.projectRoot, "input.txt"))).toBe(false);
    expect(existsSync(join(scenario.skillDir, "input.txt"))).toBe(true);
    expect(readFileSync(join(scenario.skillDir, "input.txt"), "utf8")).toBe("hello input");
    expect(err.join("")).toContain("This will make 8 model runs: 4 agent runs and 4 checks.");
    const text = out.join("");
    const lines = text.trimEnd().split("\n");
    expect(lines[0]).toContain("case");
    expect(lines[0]).toContain("with");
    expect(lines[0]).toContain("without");
    expect(lines[0]).toContain("tokens");
    expect(lines[0]).toContain("cost");
    expect(text).toContain("one");
    expect(text).toContain("two");
    expect(text).toContain("1/1 (100%)");
    expect(text).toContain("0/1 (0%)");
    expect(text).toContain("120 / 40");
    expect(text).toContain("$0.0020 / $0.0010");
    expect(lines[lines.length - 1]).toContain("difference:");
    expect(lines[lines.length - 1]).toContain("with 100% (2/2)");
    expect(lines[lines.length - 1]).toContain("without 0% (0/2)");
    expect(lines[lines.length - 1]).toContain("+100 points");
    expect(lines[lines.length - 1]).toContain("+160");
    expect(lines[lines.length - 1]).toContain("+$0.0020");
  });

  test("asks before starting and runs nothing when the answer is no", async () => {
    const scenario = setup("user", [baseEval()]);
    withInput(scenario);
    const { io, err, questions } = capture(false);
    let agentCalls = 0;
    let judgeCalls = 0;
    const res = await runSkillsTestCommand(["demo"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async () => {
          agentCalls++;
          return { ok: true, answer: "done", tokens: 1, costUsd: 0 };
        },
        judge: async () => {
          judgeCalls++;
          return { verdict: "yes", quote: "" };
        },
      },
    });
    expect(res.exitCode).toBe(3);
    expect(err.join("")).toContain("This will make 4 model runs: 2 agent runs and 2 checks.");
    expect(questions).toEqual(["Run the skill tests?"]);
    expect(err.join("")).toContain("not run");
    expect(agentCalls).toBe(0);
    expect(judgeCalls).toBe(0);
  });

  test("asks and then runs when confirmed", async () => {
    const scenario = setup("user", [baseEval()]);
    withInput(scenario);
    const { io, questions } = capture(true);
    let agentCalls = 0;
    const res = await runSkillsTestCommand(["demo"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async () => {
          agentCalls++;
          return { ok: true, answer: "done", tokens: 1, costUsd: 0 };
        },
        judge: async () => ({ verdict: "cannot tell", quote: "" }),
      },
    });
    expect(res.exitCode).toBe(0);
    expect(questions.length).toBe(1);
    expect(agentCalls).toBe(2);
  });

  test("--json prints only JSON with scores, tokens, cost and difference", async () => {
    const scenario = setup("user", [baseEval()]);
    withInput(scenario);
    const { io, out } = capture();
    const res = await runSkillsTestCommand(["demo", "--yes", "--json"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async (req) => ({
          ok: true,
          answer: req.withSkill ? "The demo is done" : "no",
          tokens: req.withSkill ? 10 : 20,
          costUsd: req.withSkill ? 0.01 : 0.02,
        }),
        judge: async (input) =>
          input.answer.includes("done")
            ? { verdict: "yes", quote: "demo is done" }
            : { verdict: "no", quote: "no" },
      },
    });
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(out.join("")) as Record<string, any>;
    expect(parsed.skill).toBe("demo");
    expect(parsed.cases).toHaveLength(1);
    expect(parsed.cases[0].id).toBe("one");
    expect(parsed.cases[0].with.yes).toBe(1);
    expect(parsed.cases[0].with.percent).toBe(100);
    expect(parsed.cases[0].with.tokens).toBe(10);
    expect(parsed.cases[0].with.costUsd).toBeCloseTo(0.01);
    expect(parsed.cases[0].with.expectations[0]).toEqual({
      expectation: "The answer says the demo is done",
      verdict: "yes",
      quote: "demo is done",
    });
    expect(parsed.cases[0].without.yes).toBe(0);
    expect(parsed.difference.points).toBe(100);
    expect(parsed.difference.tokens).toBe(-10);
    expect(parsed.difference.costUsd).toBeCloseTo(-0.01);
  });

  test("--case selects one case, unknown case fails before running", async () => {
    const scenario = setup("user", [baseEval("one"), baseEval("two")]);
    withInput(scenario);
    const { io, err } = capture();
    const seen: string[] = [];
    const deps = {
      runAgent: async (req: AgentRunRequest) => {
        seen.push(req.prompt);
        return { ok: true, answer: "The demo is done", tokens: 1, costUsd: 0 };
      },
      judge: async () => ({ verdict: "yes" as const, quote: "done" }),
    };
    const res = await runSkillsTestCommand(["demo", "--yes", "--case", "two"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps,
    });
    expect(res.exitCode).toBe(0);
    expect(seen.every((p) => p === "Do the demo")).toBe(true);
    expect(seen).toHaveLength(2);
    const missing = await runSkillsTestCommand(["demo", "--yes", "--case", "nope"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps,
    });
    expect(missing.exitCode).toBe(3);
    expect(err.join("")).toContain('no case "nope"');
  });

  test("scores only yes verdicts and counts each expectation per run", async () => {
    const evals = [
      { ...baseEval(), expectations: ["First thing", "Second thing", "Third thing"] },
    ];
    const scenario = setup("user", evals);
    withInput(scenario);
    const { io, out } = capture();
    const seen: JudgeInput[] = [];
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async (req) => ({
          ok: true,
          answer: req.withSkill ? "with answer" : "without answer",
          tokens: 1,
          costUsd: 0,
        }),
        judge: async (input) => {
          seen.push(input);
          if (input.answer === "with answer") {
            if (input.expectation === "First thing") return { verdict: "yes", quote: "a" };
            if (input.expectation === "Second thing") return { verdict: "yes", quote: "b" };
            return { verdict: "cannot tell", quote: "" };
          }
          return { verdict: "no", quote: "c" };
        },
      },
    });
    expect(res.exitCode).toBe(0);
    expect(seen).toHaveLength(6);
    expect(seen.filter((s) => s.answer === "with answer")).toHaveLength(3);
    expect(seen.filter((s) => s.answer === "without answer")).toHaveLength(3);
    expect(out.join("")).toContain("2/3 (67%)");
    expect(out.join("")).toContain("0/3 (0%)");
  });

  test("refuses an unknown skill and a flagged skill without running or approving anything", async () => {
    const scenario = setup("user", [baseEval()]);
    withInput(scenario);
    const ioOf = () => capture();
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
      io: ioOf().io,
      deps,
    });
    expect(missing.exitCode).toBe(3);

    process.env[SKILLS_HOME_ENV] = scenario.homeDir;
    const set = openSkillSet({
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      attended: false,
      toolNames: new Set(defaultCatalog().base.tools.keys()),
    });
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
    const set = openSkillSet({
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      attended: false,
      toolNames: new Set(defaultCatalog().base.tools.keys()),
    });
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
    const ioOf = () => capture();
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
    const set = openSkillSet({
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      attended: false,
      toolNames: new Set(defaultCatalog().base.tools.keys()),
    });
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

  test("a trusted, approved project skill with a saved clean check runs", async () => {
    const scenario = setup("project", [baseEval()]);
    withInput(scenario);
    const set = openSkillSet({
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      attended: false,
      toolNames: new Set(defaultCatalog().base.tools.keys()),
    });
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

  test("prints hostile case ids and judge quotes without escape codes", async () => {
    const scenario = setup("user", [{ ...baseEval('\u001b[31mred\nline'), expectations: ["ok"] }]);
    withInput(scenario);
    const { io, out } = capture();
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async () => ({ ok: true, answer: "The demo is done", tokens: 1, costUsd: 0 }),
        judge: async () => ({ verdict: "yes", quote: "\u001b[32mquote\u001b[0m" }),
      },
    });
    expect(res.exitCode).toBe(0);
    const text = out.join("");
    expect(text.includes("\u001b")).toBe(false);
    expect(text).toContain("red");
  });

  test("reports usage errors and handles a failed agent run", async () => {
    const scenario = setup("user", [baseEval()]);
    withInput(scenario);
    const usage = await runSkillsTestCommand([], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io: capture().io,
    });
    expect(usage.exitCode).toBe(3);
    const { io, out } = capture();
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async (req) => {
          if (req.withSkill) throw new Error("boom");
          return { ok: false, answer: "", tokens: 0, costUsd: 0, error: "exec exited with code 1" };
        },
        judge: async () => ({ verdict: "cannot tell", quote: "" }),
      },
    });
    expect(res.exitCode).toBe(0);
    expect(out.join("")).toContain("0/1 (0%)");
  });
});
