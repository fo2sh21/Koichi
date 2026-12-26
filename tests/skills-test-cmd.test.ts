import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSkillsTestCommand, type AgentRunRequest } from "../src/runtime/skills-test-cmd.ts";
import { makeAgentRunner } from "../src/runtime/skills-test-run.ts";
import type { JudgeInput } from "../src/skills/test-judge.ts";
import { baseEval, capture, cleanupRoots, setup, withInput, type EvalSpec } from "./skills-test-fixtures.ts";

afterEach(cleanupRoots);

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
    expect(readFileSync(join(scenario.skillDir, "input.txt"), "utf8")).toBe("hello input");
    expect(err.join("")).toContain("This will make 8 model runs: 4 agent runs and 4 checks.");
    const text = out.join("");
    const lines = text.trimEnd().split("\n");
    expect(lines[0]).toContain("case");
    expect(lines[0]).toContain("with");
    expect(lines[0]).toContain("without");
    expect(lines[0]).toContain("tokens");
    expect(lines[0]).toContain("cost");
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
    const evals = [{ ...baseEval(), expectations: ["First thing", "Second thing", "Third thing"] }];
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

  test("prints hostile case ids and judge quotes without escape codes", async () => {
    const scenario = setup("user", [{ ...baseEval("\u001b[31mred\nline"), expectations: ["ok"] }]);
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
    let judgeCalls = 0;
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async (req) => {
          if (req.withSkill) throw new Error("boom");
          return { ok: false, answer: "", tokens: 5, costUsd: 0.001, error: "exec exited with code 1" };
        },
        judge: async () => {
          judgeCalls++;
          return { verdict: "cannot tell", quote: "" };
        },
      },
    });
    expect(res.exitCode).toBe(3);
    const text = out.join("");
    expect(judgeCalls).toBe(0);
    expect(text).not.toContain("0/1 (0%)");
    const lines = text.trimEnd().split("\n");
    const row = lines.find((line) => line.startsWith("one "))!;
    expect(row).toContain("failed | failed");
    expect(row).toContain("0 / 5");
    expect(row).toContain("$0.0000 / $0.0010");
    expect(text).toContain("failed: case one (with): boom");
    expect(text).toContain("failed: case one (without): exec exited with code 1");
    const last = lines[lines.length - 1]!;
    expect(last).toContain("difference: no score to compare");
    expect(last).not.toContain("%");
    expect(last).toContain("-5");
    expect(last).toContain("-$0.0010");
    expect(last.endsWith("(2 runs failed)")).toBe(true);
  });

  test("a single failed side shows failed, keeps its costs and leaves its case out of the score", async () => {
    const scenario = setup("user", [baseEval("one")]);
    withInput(scenario);
    const { io, out } = capture();
    let judgeCalls = 0;
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async (req) => {
          if (req.withSkill) {
            return { ok: false, answer: "", tokens: 7, costUsd: 0.003, error: "exec exited with code 1" };
          }
          return { ok: true, answer: "The demo is done", tokens: 2, costUsd: 0.001 };
        },
        judge: async () => {
          judgeCalls++;
          return { verdict: "yes", quote: "done" };
        },
      },
    });
    expect(res.exitCode).toBe(3);
    expect(judgeCalls).toBe(1);
    const text = out.join("");
    const lines = text.trimEnd().split("\n");
    const row = lines.find((line) => line.startsWith("one "))!;
    expect(row).toContain("failed");
    expect(row).toContain("1/1 (100%)");
    expect(row).toContain("7 / 2");
    expect(row).toContain("$0.0030 / $0.0010");
    expect(text).toContain("failed: case one (with): exec exited with code 1");
    const last = lines[lines.length - 1]!;
    expect(last).toContain("difference: no score to compare");
    expect(last).not.toContain("%");
    expect(last).toContain("+5");
    expect(last).toContain("+$0.0020");
    expect(last.endsWith("(1 runs failed)")).toBe(true);
  });

  test("compares the score only across cases whose two sides both ran", async () => {
    const evals = [baseEval("one"), { ...baseEval("two"), prompt: "Do demo again" }];
    const scenario = setup("user", evals);
    withInput(scenario);
    const { io, out } = capture();
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async (req) => {
          if (req.prompt === "Do the demo" && !req.withSkill) throw new Error("without broke");
          return { ok: true, answer: req.withSkill ? "The demo is done" : "no", tokens: 2, costUsd: 0 };
        },
        judge: async (input) =>
          input.answer === "The demo is done" ? { verdict: "yes", quote: "done" } : { verdict: "no", quote: "no" },
      },
    });
    expect(res.exitCode).toBe(3);
    const text = out.join("");
    const last = text.trimEnd().split("\n").at(-1)!;
    expect(last).toContain("with 100% (1/1)");
    expect(last).toContain("without 0% (0/1)");
    expect(last).toContain("+100 points");
    expect(last.endsWith("(1 runs failed)")).toBe(true);
    expect(text).toContain("failed: case one (without): without broke");
  });

  test("all runs failing prints failed cells, no score comparison and calls no judge", async () => {
    const scenario = setup("user", [baseEval()]);
    withInput(scenario);
    const { io, out } = capture();
    let judgeCalls = 0;
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async () => ({ ok: false, answer: "", tokens: 3, costUsd: 0.002, error: "no provider" }),
        judge: async () => {
          judgeCalls++;
          return { verdict: "yes", quote: "" };
        },
      },
    });
    expect(res.exitCode).toBe(3);
    expect(judgeCalls).toBe(0);
    const text = out.join("");
    const row = text.trimEnd().split("\n").find((line) => line.startsWith("one "))!;
    expect(row).toContain("failed | failed");
    expect(text).toContain("failed: case one (with): no provider");
    expect(text).toContain("failed: case one (without): no provider");
    const last = text.trimEnd().split("\n").at(-1)!;
    expect(last).toContain("difference: no score to compare");
    expect(last).not.toContain("%");
    expect(last.endsWith("(2 runs failed)")).toBe(true);
  });

  test("never calls the judge for a failed side", async () => {
    const scenario = setup("user", [baseEval()]);
    withInput(scenario);
    const { io } = capture();
    const seen: JudgeInput[] = [];
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async (req) =>
          req.withSkill
            ? { ok: false, answer: "", tokens: 0, costUsd: 0, error: "failed with side" }
            : { ok: true, answer: "good answer", tokens: 1, costUsd: 0 },
        judge: async (input) => {
          seen.push(input);
          return { verdict: "yes", quote: "ok" };
        },
      },
    });
    expect(res.exitCode).toBe(3);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.answer).toBe("good answer");
  });

  test("JSON reports failedRuns and omits expectations for a failed side", async () => {
    const scenario = setup("user", [baseEval()]);
    withInput(scenario);
    const { io, out } = capture();
    const res = await runSkillsTestCommand(["demo", "--yes", "--json"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async (req) =>
          req.withSkill
            ? { ok: false, answer: "", tokens: 6, costUsd: 0.004, error: "boom" }
            : { ok: true, answer: "The demo is done", tokens: 1, costUsd: 0.001 },
        judge: async () => ({ verdict: "yes", quote: "done" }),
      },
    });
    expect(res.exitCode).toBe(3);
    const parsed = JSON.parse(out.join("")) as Record<string, any>;
    expect(parsed.failedRuns).toBe(1);
    expect(parsed.cases[0].with.ok).toBe(false);
    expect(parsed.cases[0].with.error).toBe("boom");
    expect(parsed.cases[0].with.expectations).toBeUndefined();
    expect(parsed.cases[0].with.tokens).toBe(6);
    expect(parsed.cases[0].with.costUsd).toBeCloseTo(0.004);
    expect(parsed.cases[0].without.ok).toBe(true);
    expect(parsed.cases[0].without.expectations).toHaveLength(1);
    expect(parsed.difference.total).toBe(0);
  });

  test("leaves the evals folder out of the copied skill but keeps its other files", async () => {
    const scenario = setup("user", [baseEval()]);
    withInput(scenario);
    const { io, out } = capture();
    let sawSkill = false;
    let sawInput = false;
    let sawEvals = true;
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async (req) => {
          if (req.withSkill) {
            const copied = join(req.skillsHome, ".agents", "skills", "demo");
            sawSkill = existsSync(join(copied, "SKILL.md"));
            sawInput = existsSync(join(copied, "input.txt"));
            sawEvals = existsSync(join(copied, "evals")) || existsSync(join(copied, "evals", "evals.json"));
          }
          return { ok: true, answer: "The demo is done", tokens: 1, costUsd: 0 };
        },
        judge: async () => ({ verdict: "yes", quote: "done" }),
      },
    });
    expect(res.exitCode).toBe(0);
    expect(sawSkill).toBe(true);
    expect(sawInput).toBe(true);
    expect(sawEvals).toBe(false);
    expect(out.join("")).toContain("1/1 (100%)");
  });

  test("leaves evals content reached through a link out of the copied skill while keeping other internal links", async () => {
    const scenario = setup("user", [baseEval()]);
    withInput(scenario);
    mkdirSync(join(scenario.skillDir, "ref"), { recursive: true });
    writeFileSync(join(scenario.skillDir, "ref", "guide.txt"), "internal guide", "utf8");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(join(scenario.skillDir, "evals"), join(scenario.skillDir, "evals-copy"), linkType);
    symlinkSync(join(scenario.skillDir, "ref"), join(scenario.skillDir, "ref-link"), linkType);
    let fileLinkMade = false;
    if (process.platform !== "win32") {
      symlinkSync(join(scenario.skillDir, "evals", "evals.json"), join(scenario.skillDir, "hint.txt"));
      fileLinkMade = true;
    }
    const { io } = capture();
    let sawEvalsLink = true;
    let sawEvalsFolder = true;
    let sawSuffixFile = true;
    let sawRef = false;
    let sawRefLink = false;
    let sawSkill = false;
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async (req) => {
          if (req.withSkill) {
            const copied = join(req.skillsHome, ".agents", "skills", "demo");
            sawSkill = existsSync(join(copied, "SKILL.md"));
            sawEvalsFolder = existsSync(join(copied, "evals"));
            sawEvalsLink = existsSync(join(copied, "evals-copy"));
            sawSuffixFile = fileLinkMade ? existsSync(join(copied, "hint.txt")) : false;
            sawRef = existsSync(join(copied, "ref", "guide.txt"));
            sawRefLink = existsSync(join(copied, "ref-link", "guide.txt"));
          }
          return { ok: true, answer: "The demo is done.", tokens: 10, costUsd: 0 };
        },
        judge: async () => ({ verdict: "yes", quote: "done" }),
      },
    });
    expect(res.exitCode).toBe(0);
    expect(sawSkill).toBe(true);
    expect(sawEvalsFolder).toBe(false);
    expect(sawEvalsLink).toBe(false);
    if (fileLinkMade) expect(sawSuffixFile).toBe(false);
    expect(sawRef).toBe(true);
    expect(sawRefLink).toBe(true);
  });

  test("agent runner sends a prompt starting with -- as the prompt, not as a flag", async () => {
    const base = mkdtempSync(join(tmpdir(), "skills-test-runner-"));
    try {
      const stateDir = join(base, "state");
      const projectDir = join(base, "project");
      const skillsHome = join(base, "home");
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(projectDir, { recursive: true });
      mkdirSync(skillsHome, { recursive: true });
      const userConfig = join(stateDir, "user.json");
      writeFileSync(userConfig, JSON.stringify({ provider: "no-such-provider-xyz" }), "utf8");
      const res = await makeAgentRunner(userConfig)({
        prompt: "--explain what this flag does",
        projectDir,
        stateDir,
        skillsHome,
        withSkill: false,
      });
      expect(res.ok).toBe(false);
      expect(res.error ?? "").not.toContain("unknown flag");
      expect(res.error ?? "").not.toContain("usage:");
      expect(res.error ?? "").toContain("no-such-provider-xyz");
    } finally {
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          rmSync(base, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    }
  });

  test("scrubs fake keys from runner errors, expectations, case ids, skill names and quotes in JSON", async () => {
    const fakeKey = ["sk-", "live", "0123456789", "abcdef"].join("");
    const evals = [{ ...baseEval(`case ${fakeKey}`), expectations: [`The answer uses ${fakeKey}`] }];
    const scenario = setup("user", evals, { name: fakeKey });
    withInput(scenario);
    const { io, out } = capture();
    const res = await runSkillsTestCommand([fakeKey, "--yes", "--json"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async (req) =>
          req.withSkill
            ? { ok: true, answer: `answer ${fakeKey}`, tokens: 1, costUsd: 0 }
            : { ok: false, answer: "", tokens: 0, costUsd: 0, error: `exec failed with key ${fakeKey}` },
        judge: async () => ({ verdict: "yes", quote: `quoted ${fakeKey}` }),
      },
    });
    expect(res.exitCode).toBe(3);
    const text = out.join("");
    expect(text).not.toContain(fakeKey);
    expect(text).toContain("[REDACTED:VALUE]");
    const parsed = JSON.parse(text) as Record<string, any>;
    expect(parsed.skill).not.toContain(fakeKey);
    expect(parsed.cases[0].id).not.toContain(fakeKey);
    expect(parsed.cases[0].without.error).not.toContain(fakeKey);
    expect(parsed.cases[0].with.expectations[0].expectation).not.toContain(fakeKey);
    expect(parsed.cases[0].with.expectations[0].quote).not.toContain(fakeKey);
    expect(parsed.cases[0].without.expectations).toBeUndefined();
  });

  test("judges a case without expectations once against expected_output and counts it", async () => {
    const noExpectations = {
      id: "one",
      prompt: "Do the demo",
      expected_output: "The demo is done",
      files: ["input.txt"],
    } as EvalSpec;
    const scenario = setup("user", [noExpectations]);
    withInput(scenario);
    const { io, out, err } = capture();
    const seen: JudgeInput[] = [];
    const res = await runSkillsTestCommand(["demo", "--yes"], {
      stateDir: scenario.stateDir,
      projectRoot: scenario.projectRoot,
      io,
      deps: {
        runAgent: async (req) => ({ ok: true, answer: req.withSkill ? "done" : "no", tokens: 1, costUsd: 0 }),
        judge: async (input) => {
          seen.push(input);
          return { verdict: "yes", quote: "done" };
        },
      },
    });
    expect(res.exitCode).toBe(0);
    expect(err.join("")).toContain("This will make 4 model runs: 2 agent runs and 2 checks.");
    expect(seen).toHaveLength(2);
    expect(seen.every((input) => input.expectation === "The demo is done")).toBe(true);
    expect(out.join("")).toContain("1/1 (100%)");
  });

  test("says judge calls are not included in the totals", async () => {
    const scenario = setup("user", [baseEval()]);
    withInput(scenario);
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
    const lines = out.join("").trimEnd().split("\n");
    expect(lines[lines.length - 2]).toContain("judge calls are not included");
    expect(lines[lines.length - 1]).toContain("difference:");
  });
});
