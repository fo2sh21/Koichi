import { copyFileSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseSingleFlag, withoutFlags } from "../core/cli-flags.ts";
import { scrubSecretValuesOnlyWithFlag } from "../core/scrub.ts";
import { defaultStateDir } from "../core/state-dir.ts";
import { sanitizeText } from "../core/text-sanitize.ts";
import { fileIdentity, loadSkillEvals, type LoadedSkillEvals, type SkillEvalCase } from "../skills/test-cases.ts";
import type { JudgeAnswer, JudgeVerdict } from "../skills/test-judge.ts";
import { defaultCatalog } from "../tools/catalog.ts";
import { containedIn } from "../tools/paths.ts";
import { EXIT_CODES } from "./exec/exec.ts";
import { ttyConfirm } from "./land.ts";
import { openSkillSet } from "./skills-home.ts";
import {
  makeAgentRunner,
  makeDefaultJudge,
  userConfigPathFor,
  type AgentRunRequest,
  type AgentRunResult,
  type JudgeFn,
} from "./skills-test-run.ts";
import {
  cleanCell,
  failedRunCount,
  jsonReport,
  renderTable,
  type CaseResult,
  type ExpectationResult,
  type SideResult,
} from "./skills-test-report.ts";

export type { AgentRunRequest, AgentRunResult } from "./skills-test-run.ts";

export interface SkillsTestIO {
  stdout(data: string): void;
  stderr(data: string): void;
  confirm(question: string): Promise<boolean>;
}

export interface SkillsTestDeps {
  runAgent(req: AgentRunRequest): Promise<AgentRunResult>;
  judge: JudgeFn;
}

export interface SkillsTestOptions {
  stateDir?: string;
  projectRoot: string;
  io?: SkillsTestIO;
  deps?: Partial<SkillsTestDeps>;
}

const USAGE =
  "usage: koichi skills test <name> [--case <id>] [--json] [--yes] [--project-root dir] [--state-dir dir]";
const SIDES = ["with", "without"] as const;

const PROCESS_IO: SkillsTestIO = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  confirm: ttyConfirm,
};

function cleanError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return scrubSecretValuesOnlyWithFlag(sanitizeText(msg)).out;
}

function optionWords(argv: readonly string[]): string[] {
  const stateFlag = parseSingleFlag(argv, "--state-dir");
  if (!stateFlag.ok) throw new Error(stateFlag.message);
  const rootFlag = parseSingleFlag(argv, "--project-root");
  if (!rootFlag.ok) throw new Error(rootFlag.message);
  const caseFlag = parseSingleFlag(argv, "--case");
  if (!caseFlag.ok) throw new Error(caseFlag.message);
  const knownValue = new Set(["--case", "--state-dir", "--project-root"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--json" || a === "--yes") continue;
    const name = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    if (knownValue.has(name)) {
      if (!a.includes("=")) i++;
      continue;
    }
    if (a.startsWith("-")) throw new Error(`unknown flag ${name}`);
  }
  return withoutFlags(argv, ["--case", "--state-dir", "--project-root"]).filter(
    (a) => a !== "--json" && a !== "--yes" && !a.startsWith("-"),
  );
}

function copyCaseFiles(item: SkillEvalCase, projectDir: string): void {
  for (const file of item.files) {
    const dest = join(projectDir, ...file.path.split("/"));
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(file.sourcePath, dest);
  }
}

function collectFileIdentities(dir: string, out: Set<string>, seen = new Set<string>()): void {
  let real: string;
  try {
    real = realpathSync(dir);
  } catch {
    return;
  }
  if (seen.has(real)) return;
  seen.add(real);
  let names: string[];
  try {
    names = readdirSync(real);
  } catch {
    return;
  }
  for (const name of names) {
    const abs = join(real, name);
    let stats;
    try {
      stats = lstatSync(abs);
    } catch {
      continue;
    }
    if (stats.isDirectory()) {
      collectFileIdentities(abs, out, seen);
      continue;
    }
    if (!stats.isFile()) continue;
    const id = fileIdentity(abs);
    if (id !== null) out.add(id);
  }
}

function copySkill(skillDir: string, homeDir: string, skillName: string): void {
  const dest = join(homeDir, ".agents", "skills", skillName);
  let evalsReal: string | null = null;
  const evalIds = new Set<string>();
  try {
    evalsReal = realpathSync(join(realpathSync(skillDir), "evals"));
    collectFileIdentities(evalsReal, evalIds);
  } catch {}
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(skillDir, dest, {
    recursive: true,
    dereference: true,
    filter: (src) => {
      let real: string;
      try {
        real = realpathSync(src);
      } catch {
        return false;
      }
      if (evalsReal !== null && containedIn(evalsReal, real)) return false;
      if (evalIds.size > 0) {
        const id = fileIdentity(src);
        if (id !== null && evalIds.has(id)) return false;
      }
      return true;
    },
  });
}

function judgeExpectations(item: SkillEvalCase): string[] {
  return item.expectations.length > 0 ? item.expectations : [item.expectedOutput];
}

function normalizeVerdict(value: unknown): JudgeVerdict {
  return value === "yes" || value === "no" || value === "cannot tell" ? value : "cannot tell";
}

function normalizedRun(result: AgentRunResult): AgentRunResult {
  const ok = result.ok === true;
  const rawError = result.error !== undefined ? cleanError(result.error).trim() : "";
  const error = rawError !== "" ? rawError : ok ? undefined : "agent run failed";
  return {
    ok,
    answer: typeof result.answer === "string" ? result.answer : "",
    tokens: Number.isFinite(result.tokens) ? result.tokens : 0,
    costUsd: Number.isFinite(result.costUsd) ? result.costUsd : 0,
    ...(error !== undefined ? { error } : {}),
  };
}

async function runSide(
  item: SkillEvalCase,
  base: string,
  side: (typeof SIDES)[number],
  skillDir: string,
  skillName: string,
  deps: SkillsTestDeps,
): Promise<SideResult> {
  const dir = join(base, side);
  const projectDir = join(dir, "project");
  const stateDir = join(dir, "state");
  const skillsHome = join(dir, "home");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(skillsHome, { recursive: true });
  copyCaseFiles(item, projectDir);
  if (side === "with") copySkill(skillDir, skillsHome, skillName);

  let run: AgentRunResult;
  try {
    run = normalizedRun(
      await deps.runAgent({
        prompt: item.prompt,
        projectDir,
        stateDir,
        skillsHome,
        withSkill: side === "with",
      }),
    );
  } catch (e) {
    const message = cleanError(e).trim() || "agent run failed";
    run = { ok: false, answer: "", tokens: 0, costUsd: 0, error: message };
  }

  if (!run.ok) {
    return {
      ok: false,
      error: run.error ?? "agent run failed",
      tokens: run.tokens,
      costUsd: run.costUsd,
      yes: 0,
      total: 0,
      expectations: [],
    };
  }

  const expectations: ExpectationResult[] = [];
  const toCheck = judgeExpectations(item);
  let yes = 0;
  for (const expectation of toCheck) {
    let judged: JudgeAnswer;
    try {
      judged = await deps.judge({
        prompt: item.prompt,
        expectedOutput: item.expectedOutput,
        expectation,
        answer: run.answer,
      });
    } catch {
      judged = { verdict: "cannot tell", quote: "" };
    }
    const verdict = normalizeVerdict(judged.verdict);
    const quote = cleanCell(typeof judged.quote === "string" ? judged.quote.slice(0, 200) : "");
    if (verdict === "yes") yes++;
    expectations.push({ expectation: cleanCell(expectation), verdict, quote });
  }
  const sideResult: SideResult = {
    ok: run.ok,
    tokens: run.tokens,
    costUsd: run.costUsd,
    yes,
    total: toCheck.length,
    expectations,
  };
  if (run.error !== undefined) sideResult.error = run.error;
  return sideResult;
}

export async function runSkillsTestCommand(
  argv: readonly string[],
  opts: SkillsTestOptions,
): Promise<{ exitCode: number; output: unknown }> {
  const io = opts.io ?? PROCESS_IO;
  const fail = (message: string): { exitCode: number; output: unknown } => {
    io.stderr(`error: ${cleanError(message)}\n`);
    return { exitCode: EXIT_CODES.ERROR, output: undefined };
  };
  const stateDir = opts.stateDir ?? defaultStateDir();
  const projectRoot = resolve(opts.projectRoot);
  const userConfigPath = userConfigPathFor(stateDir);

  try {
    const words = optionWords(argv);
    const asJson = argv.includes("--json");
    const yes = argv.includes("--yes");
    const caseFlag = parseSingleFlag(argv, "--case");
    if (!caseFlag.ok) return fail(caseFlag.message);
    const onlyCase = caseFlag.value?.trim();
    if (onlyCase !== undefined && onlyCase === "") return fail("missing value for --case");
    if (words.length !== 1) return fail(USAGE);
    const name = words[0]!;

    const set = openSkillSet({
      stateDir,
      projectRoot,
      attended: false,
      toolNames: new Set(defaultCatalog().base.tools.keys()),
    });
    let loaded: LoadedSkillEvals;
    let skillDir: string;
    let hasPaths = false;
    try {
      const skill = set.skill(name);
      if (!skill) return fail(`unknown skill "${name}"`);
      const status = set.status(name)!;
      if (status.manual) return fail(`skill "${name}" is manual-only; the test cannot call it`);
      const flagged = status.check?.outcome === "flagged" && status.setting.acceptedHash !== status.hash;
      if (!status.usable || flagged) {
        const reason = flagged && status.reason === undefined ? `skill "${name}" was flagged by check` : (status.reason ?? status.state);
        return fail(`skill "${name}" is not usable: ${reason}`);
      }
      skillDir = skill.dir;
      hasPaths = skill.paths.length > 0;
      loaded = loadSkillEvals(skill);
    } finally {
      set.close();
    }
    if (hasPaths) {
      io.stderr(`warning: skill "${name}" has paths and only appears after a matching file is read; the test runs may not offer it\n`);
    }
    const cases = onlyCase !== undefined ? loaded.cases.filter((c) => c.id === onlyCase) : loaded.cases;
    if (onlyCase !== undefined && cases.length === 0) {
      return fail(`no case "${onlyCase}" in evals/evals.json for skill "${name}"`);
    }

    const runAgent = opts.deps?.runAgent ?? makeAgentRunner(userConfigPath);
    const judge = opts.deps?.judge ?? makeDefaultJudge(stateDir, projectRoot);
    const deps: SkillsTestDeps = { runAgent, judge };

    const agentRuns = cases.length * 2;
    const judgeRuns = cases.reduce((n, c) => n + judgeExpectations(c).length * 2, 0);
    io.stderr(`This will make ${agentRuns + judgeRuns} model runs: ${agentRuns} agent runs and ${judgeRuns} checks.\n`);
    if (!yes) {
      const ok = await io.confirm("Run the skill tests?");
      if (!ok) return fail("not run; a person must answer y at a terminal or pass --yes");
    }

    const results: CaseResult[] = [];
    for (const item of cases) {
      const base = mkdtempSync(join(tmpdir(), "koichi-skill-test-"));
      try {
        const withSide = await runSide(item, base, "with", skillDir, name, deps);
        const withoutSide = await runSide(item, base, "without", skillDir, name, deps);
        results.push({ id: item.id, with: withSide, without: withoutSide });
      } finally {
        try {
          rmSync(base, { recursive: true, force: true });
        } catch {}
      }
    }

    if (asJson) {
      io.stdout(`${JSON.stringify(jsonReport(results, name), null, 2)}\n`);
    } else {
      io.stdout(renderTable(results));
    }
    return { exitCode: failedRunCount(results) > 0 ? EXIT_CODES.ERROR : EXIT_CODES.SUCCESS, output: undefined };
  } catch (e) {
    return fail(cleanError(e));
  }
}
