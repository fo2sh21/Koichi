import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { trustFolder } from "../src/config/folder-trust.ts";
import type { Approver } from "../src/outside/approvals.ts";
import type { SkillsTestIO } from "../src/runtime/skills-test-cmd.ts";
import { SKILLS_HOME_ENV } from "../src/runtime/skills-home.ts";

export const roots: string[] = [];
const initialSkillsHome = process.env[SKILLS_HOME_ENV];
export const person: Approver = { clientId: "c1", name: "owner", kind: "human", scopes: ["admin"] };
export const NOW = "2026-01-01T00:00:00.000Z";

export function cleanupRoots(): void {
  if (initialSkillsHome === undefined) delete process.env[SKILLS_HOME_ENV];
  else process.env[SKILLS_HOME_ENV] = initialSkillsHome;
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

export interface Captured {
  io: SkillsTestIO;
  out: string[];
  err: string[];
  questions: string[];
}

export function capture(confirmAnswer = true): Captured {
  const out: string[] = [];
  const err: string[] = [];
  const questions: string[] = [];
  return {
    out,
    err,
    questions,
    io: {
      stdout: (s) => out.push(s),
      stderr: (s) => err.push(s),
      confirm: async (q) => {
        questions.push(q);
        return confirmAnswer;
      },
    },
  };
}

export interface Scenario {
  stateDir: string;
  projectRoot: string;
  homeDir: string;
  skillDir: string;
}

export interface EvalSpec {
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

export function setup(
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
    "evals/evals.json": JSON.stringify({ skill_name: name, evals }),
  });
  if (kind === "user") process.env[SKILLS_HOME_ENV] = homeDir;
  else {
    delete process.env[SKILLS_HOME_ENV];
    trustFolder(stateDir, projectRoot);
  }
  return { stateDir, projectRoot, homeDir, skillDir };
}

export function baseEval(id = "one"): EvalSpec {
  return {
    id,
    prompt: "Do the demo",
    expected_output: "The demo is done",
    files: ["input.txt"],
    expectations: ["The answer says the demo is done"],
  };
}

export function withInput(scenario: Scenario, content = "hello input"): void {
  writeFileSync(join(scenario.skillDir, "input.txt"), content, "utf8");
}
