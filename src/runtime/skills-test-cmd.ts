import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { USER_CONFIG_ENV } from "../core/app-name.ts";
import { parseSingleFlag, withoutFlags } from "../core/cli-flags.ts";
import { scrubSecretValuesOnlyWithFlag } from "../core/scrub.ts";
import { openDatabase } from "../core/sqlite.ts";
import { defaultStateDir } from "../core/state-dir.ts";
import { sanitizeText } from "../core/text-sanitize.ts";
import { plainLine } from "../outside/card.ts";
import { assembleResponse } from "../providers/assemble.ts";
import type { Provider } from "../providers/types.ts";
import { loadSkillEvals, type LoadedSkillEvals, type SkillEvalCase } from "../skills/test-cases.ts";
import {
  buildJudgeUser,
  JUDGE_SYSTEM,
  parseJudgeAnswer,
  type JudgeAnswer,
  type JudgeInput,
  type JudgeVerdict,
} from "../skills/test-judge.ts";
import { defaultCatalog } from "../tools/catalog.ts";
import { resolveCliLiveOptions } from "./cli-live.ts";
import { EXIT_CODES, runExec } from "./exec/exec.ts";
import { ttyConfirm } from "./land.ts";
import { openSkillSet, SKILLS_HOME_ENV } from "./skills-home.ts";

export interface SkillsTestIO {
  stdout(data: string): void;
  stderr(data: string): void;
  confirm(question: string): Promise<boolean>;
}

export interface AgentRunRequest {
  prompt: string;
  projectDir: string;
  stateDir: string;
  skillsHome: string;
  withSkill: boolean;
}

export interface AgentRunResult {
  ok: boolean;
  answer: string;
  tokens: number;
  costUsd: number;
  error?: string;
}

export interface SkillsTestDeps {
  runAgent(req: AgentRunRequest): Promise<AgentRunResult>;
  judge(input: JudgeInput): Promise<JudgeAnswer>;
}

export interface SkillsTestOptions {
  stateDir?: string;
  projectRoot: string;
  io?: SkillsTestIO;
  deps?: Partial<SkillsTestDeps>;
}

interface ExpectationResult {
  expectation: string;
  verdict: JudgeVerdict;
  quote: string;
}

interface SideResult {
  ok: boolean;
  error?: string;
  tokens: number;
  costUsd: number;
  yes: number;
  total: number;
  expectations: ExpectationResult[];
}

interface CaseResult {
  id: string;
  with: SideResult;
  without: SideResult;
}

const USAGE =
  "usage: koichi skills test <name> [--case <id>] [--json] [--yes] [--project-root dir] [--state-dir dir]";
const JUDGE_TIMEOUT_MS = 60_000;
const JUDGE_MAX_TOKENS = 400;
const SIDES = ["with", "without"] as const;

const PROCESS_IO: SkillsTestIO = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  confirm: ttyConfirm,
};

function cleanCell(text: string): string {
  return plainLine(scrubSecretValuesOnlyWithFlag(sanitizeText(text)).out);
}

function cleanError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return scrubSecretValuesOnlyWithFlag(sanitizeText(msg)).out;
}

function readBudgetStats(stateDir: string): { tokens: number; costUsd: number } {
  const dbPath = join(stateDir, "harness.db");
  if (!existsSync(dbPath)) return { tokens: 0, costUsd: 0 };
  let db: ReturnType<typeof openDatabase> | null = null;
  try {
    db = openDatabase(dbPath, { readonly: true });
    const row = db
      .query("SELECT COALESCE(SUM(tokens_used), 0) AS tokens, COALESCE(SUM(cost_used), 0) AS costUsd FROM budgets")
      .get() as { tokens?: unknown; costUsd?: unknown } | null;
    const tokens = typeof row?.tokens === "number" && Number.isFinite(row.tokens) ? row.tokens : 0;
    const costUsd = typeof row?.costUsd === "number" && Number.isFinite(row.costUsd) ? row.costUsd : 0;
    return { tokens, costUsd };
  } catch {
    return { tokens: 0, costUsd: 0 };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function makeAgentRunner(userConfigPath: string): SkillsTestDeps["runAgent"] {
  return async (req) => {
    const prevHome = process.env[SKILLS_HOME_ENV];
    const prevConfig = process.env[USER_CONFIG_ENV];
    process.env[SKILLS_HOME_ENV] = req.skillsHome;
    process.env[USER_CONFIG_ENV] = userConfigPath;
    try {
      const out: string[] = [];
      const err: string[] = [];
      const code = await runExec(
        ["--no-daemon", "--project-root", req.projectDir, "--state-dir", req.stateDir, "--approve", "deny", req.prompt],
        { stdout: (s) => out.push(s), stderr: (s) => err.push(s) },
      );
      const stats = readBudgetStats(req.stateDir);
      const answer = out.join("").replace(/\r?\n$/, "");
      if (code !== EXIT_CODES.SUCCESS) {
        const tail = err.join("").trim().split(/\r?\n/).slice(-3).join(" ");
        return {
          ok: false,
          answer,
          ...stats,
          error: `exec exited with code ${code}${tail ? `: ${tail}` : ""}`,
        };
      }
      return { ok: true, answer, ...stats };
    } finally {
      if (prevHome === undefined) delete process.env[SKILLS_HOME_ENV];
      else process.env[SKILLS_HOME_ENV] = prevHome;
      if (prevConfig === undefined) delete process.env[USER_CONFIG_ENV];
      else process.env[USER_CONFIG_ENV] = prevConfig;
    }
  };
}

async function askJudge(
  provider: Provider,
  model: string,
  input: JudgeInput,
): Promise<JudgeAnswer> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), JUDGE_TIMEOUT_MS);
  try {
    const body = {
      model,
      messages: [
        { role: "system", content: JUDGE_SYSTEM },
        { role: "user", content: buildJudgeUser(input) },
      ],
      temperature: 0,
      max_tokens: JUDGE_MAX_TOKENS,
    };
    const resp = await assembleResponse(provider.send({ body, toolNames: [] }, ctrl.signal), {
      toolNames: [],
      idPrefix: "skills-test",
    });
    if (resp.error) return { verdict: "cannot tell", quote: "" };
    return parseJudgeAnswer(resp.text);
  } catch {
    return { verdict: "cannot tell", quote: "" };
  } finally {
    clearTimeout(timer);
  }
}

function makeDefaultJudge(
  stateDir: string,
  projectRoot: string,
): SkillsTestDeps["judge"] {
  const live = resolveCliLiveOptions(defaultCatalog(), [], stateDir, projectRoot);
  if (!live.ok) throw new Error(live.output);
  const model = live.modelOpts.model ?? live.modelOpts.profile?.defaultModel;
  const provider = live.modelOpts.provider;
  if (!provider || !model) {
    throw new Error("no model provider is configured; set provider in the user config");
  }
  return (input) => askJudge(provider, model, input);
}

function optionWords(argv: readonly string[]): string[] {
  const stateFlag = parseSingleFlag(argv, "--state-dir");
  if (!stateFlag.ok) throw new Error(stateFlag.message);
  const rootFlag = parseSingleFlag(argv, "--project-root");
  if (!rootFlag.ok) throw new Error(rootFlag.message);
  const caseFlag = parseSingleFlag(argv, "--case");
  if (!caseFlag.ok) throw new Error(caseFlag.message);
  for (const arg of argv) {
    if (arg === "--case" && caseFlag.value === undefined) throw new Error("missing value for --case");
  }
  if (caseFlag.value !== undefined && caseFlag.value.trim() === "") throw new Error("missing value for --case");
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

function copySkill(skillDir: string, homeDir: string, skillName: string): void {
  const dest = join(homeDir, ".agents", "skills", skillName);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(skillDir, dest, { recursive: true, dereference: true });
}

function normalizeVerdict(value: unknown): JudgeVerdict {
  return value === "yes" || value === "no" || value === "cannot tell" ? value : "cannot tell";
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
    const result = await deps.runAgent({
      prompt: item.prompt,
      projectDir,
      stateDir,
      skillsHome,
      withSkill: side === "with",
    });
    run = {
      ok: result.ok === true,
      answer: typeof result.answer === "string" ? result.answer : "",
      tokens: Number.isFinite(result.tokens) ? result.tokens : 0,
      costUsd: Number.isFinite(result.costUsd) ? result.costUsd : 0,
      ...(result.error !== undefined ? { error: result.error } : {}),
    };
  } catch (e) {
    run = { ok: false, answer: "", tokens: 0, costUsd: 0, error: cleanError(e) };
  }

  const expectations: ExpectationResult[] = [];
  let yes = 0;
  for (const expectation of item.expectations) {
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
    expectations.push({ expectation, verdict, quote });
  }
  const sideResult: SideResult = {
    ok: run.ok,
    tokens: run.tokens,
    costUsd: run.costUsd,
    yes,
    total: item.expectations.length,
    expectations,
  };
  if (run.error !== undefined) sideResult.error = run.error;
  return sideResult;
}

function percent(yes: number, total: number): number {
  return total === 0 ? 0 : Math.round((yes / total) * 100);
}

function scoreCell(side: SideResult): string {
  return `${side.yes}/${side.total} (${percent(side.yes, side.total)}%)`;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function signedUsd(value: number): string {
  if (value > 0) return `+${formatUsd(value)}`;
  if (value < 0) return `-${formatUsd(Math.abs(value))}`;
  return formatUsd(0);
}

function padCell(text: string, width: number): string {
  return text + " ".repeat(Math.max(0, width - text.length));
}

function renderTable(results: readonly CaseResult[]): string {
  const header = ["case", "with", "without", "tokens (with / without)", "cost (with / without)"];
  const rows = results.map((r) => [
    cleanCell(r.id),
    scoreCell(r.with),
    scoreCell(r.without),
    `${r.with.tokens} / ${r.without.tokens}`,
    `${formatUsd(r.with.costUsd)} / ${formatUsd(r.without.costUsd)}`,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cells: string[]): string => cells.map((c, i) => padCell(c, widths[i]!)).join(" | ").trimEnd();
  const separator = widths.map((w) => "-".repeat(w)).join("-+-");
  const lines = [line(header), separator, ...rows.map(line)];

  let yesWith = 0;
  let yesWithout = 0;
  let total = 0;
  let tokensWith = 0;
  let tokensWithout = 0;
  let costWith = 0;
  let costWithout = 0;
  for (const r of results) {
    yesWith += r.with.yes;
    yesWithout += r.without.yes;
    total += r.with.total;
    tokensWith += r.with.tokens;
    tokensWithout += r.without.tokens;
    costWith += r.with.costUsd;
    costWithout += r.without.costUsd;
  }
  const pctWith = percent(yesWith, total);
  const pctWithout = percent(yesWithout, total);
  const points = pctWith - pctWithout;
  const tokenDiff = tokensWith - tokensWithout;
  const costDiff = costWith - costWithout;
  lines.push(
    `difference: with ${pctWith}% (${yesWith}/${total}), without ${pctWithout}% (${yesWithout}/${total}), ${points >= 0 ? "+" : ""}${points} points; tokens ${tokenDiff >= 0 ? "+" : ""}${tokenDiff}; cost ${signedUsd(costDiff)}`,
  );
  return `${lines.join("\n")}\n`;
}

function sideJson(side: SideResult): Record<string, unknown> {
  return {
    ok: side.ok,
    ...(side.error !== undefined ? { error: side.error } : {}),
    yes: side.yes,
    total: side.total,
    percent: percent(side.yes, side.total),
    tokens: side.tokens,
    costUsd: side.costUsd,
    expectations: side.expectations,
  };
}

function caseJson(r: CaseResult): Record<string, unknown> {
  return { id: r.id, with: sideJson(r.with), without: sideJson(r.without) };
}

function jsonReport(results: readonly CaseResult[], skillName: string): Record<string, unknown> {
  let yesWith = 0;
  let yesWithout = 0;
  let total = 0;
  let tokensWith = 0;
  let tokensWithout = 0;
  let costWith = 0;
  let costWithout = 0;
  for (const r of results) {
    yesWith += r.with.yes;
    yesWithout += r.without.yes;
    total += r.with.total;
    tokensWith += r.with.tokens;
    tokensWithout += r.without.tokens;
    costWith += r.with.costUsd;
    costWithout += r.without.costUsd;
  }
  const withPercent = percent(yesWith, total);
  const withoutPercent = percent(yesWithout, total);
  return {
    skill: skillName,
    cases: results.map(caseJson),
    difference: {
      withPercent,
      withoutPercent,
      points: withPercent - withoutPercent,
      withYes: yesWith,
      withoutYes: yesWithout,
      total,
      tokens: tokensWith - tokensWithout,
      costUsd: costWith - costWithout,
    },
  };
}

export async function runSkillsTestCommand(
  argv: readonly string[],
  opts: SkillsTestOptions,
): Promise<{ exitCode: number; output: unknown }> {
  const io = opts.io ?? PROCESS_IO;
  const fail = (message: string): { exitCode: number; output: unknown } => {
    io.stderr(`error: ${cleanCell(message)}\n`);
    return { exitCode: EXIT_CODES.ERROR, output: undefined };
  };
  const stateDir = opts.stateDir ?? defaultStateDir();
  const projectRoot = resolve(opts.projectRoot);
  const userConfigPath = process.env[USER_CONFIG_ENV] || join(dirname(resolve(stateDir)), "config.json");

  try {
    const words = optionWords(argv);
    const asJson = argv.includes("--json");
    const yes = argv.includes("--yes");
    const caseFlag = parseSingleFlag(argv, "--case");
    if (!caseFlag.ok) return fail(caseFlag.message);
    const onlyCase = caseFlag.value?.trim();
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
    try {
      const skill = set.skill(name);
      if (!skill) return fail(`unknown skill "${name}"`);
      const status = set.status(name)!;
      const flagged = status.check?.outcome === "flagged" && status.setting.acceptedHash !== status.hash;
      if (!status.usable || flagged) {
        const reason = flagged && status.reason === undefined ? `skill "${name}" was flagged by check` : (status.reason ?? status.state);
        return fail(`skill "${name}" is not usable: ${reason}`);
      }
      skillDir = skill.dir;
      loaded = loadSkillEvals(skill);
    } finally {
      set.close();
    }
    const cases = onlyCase !== undefined ? loaded.cases.filter((c) => c.id === onlyCase) : loaded.cases;
    if (onlyCase !== undefined && cases.length === 0) {
      return fail(`no case "${onlyCase}" in evals/evals.json for skill "${name}"`);
    }

    const runAgent = opts.deps?.runAgent ?? makeAgentRunner(userConfigPath);
    const judge = opts.deps?.judge ?? makeDefaultJudge(stateDir, projectRoot);
    const deps: SkillsTestDeps = { runAgent, judge };

    const agentRuns = cases.length * 2;
    const judgeRuns = cases.reduce((n, c) => n + c.expectations.length * 2, 0);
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
    return { exitCode: EXIT_CODES.SUCCESS, output: undefined };
  } catch (e) {
    return fail(cleanError(e));
  }
}
