import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { withTempConfig } from "../graph/arms.ts";
import { gradeWorkspace } from "./grade.ts";
import {
  ARMS,
  budgetWouldPass,
  comboKey,
  isProviderFailure,
  pendingFrom,
  planRuns,
  providerFailureStreak,
  sumCosts,
  type PlannedRun,
} from "./plan.ts";
import {
  buildWorkspace,
  git,
  loadSkills,
  loadTasks,
  materializeSkill,
  readDbFacts,
  readLinesFile,
  seedSwitchedOffPartner,
  spawnExec,
  writeKeep,
  type RunLine,
  type SkillSpec,
} from "./runtime.ts";

export { ARMS, budgetWouldPass, comboKey, isProviderFailure, pendingFrom, planRuns, providerFailureStreak, sumCosts };
export type { PlannedRun };

const HARNESS_ROOT = resolve(import.meta.dir, "..", "..");
const RUN_TIMEOUT_MS = 360_000;

export interface CliOptions {
  row?: 1 | 2;
  out?: string;
  model?: string;
  maxUsd?: number;
  reps: number;
  only?: string[];
  par: number;
  dry: boolean;
  keep?: string;
  spent: number;
}

function numberFlag(name: string, raw: string): number {
  const value = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(value)) throw new Error(`${name} needs a number`);
  return value;
}

export function parseRunArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = { reps: 3, par: 1, dry: false, spent: 0 };
  const valued = new Set(["--row", "--out", "--model", "--max-usd", "--reps", "--only", "--par", "--keep", "--spent"]);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--dry") {
      opts.dry = true;
      continue;
    }
    const eq = arg.indexOf("=");
    const name = eq >= 0 ? arg.slice(0, eq) : arg;
    if (!valued.has(name)) throw new Error(`unknown argument ${arg}`);
    const raw = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
    if (raw === undefined) throw new Error(`${name} needs a value`);
    if (name === "--row") {
      if (raw !== "1" && raw !== "2") throw new Error("--row must be 1 or 2");
      opts.row = raw === "1" ? 1 : 2;
    } else if (name === "--out") opts.out = raw;
    else if (name === "--model") opts.model = raw;
    else if (name === "--max-usd") opts.maxUsd = numberFlag(name, raw);
    else if (name === "--reps") opts.reps = numberFlag(name, raw);
    else if (name === "--par") opts.par = numberFlag(name, raw);
    else if (name === "--keep") opts.keep = raw;
    else if (name === "--spent") opts.spent = numberFlag(name, raw);
    else if (name === "--only") opts.only = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  }
  if (!Number.isInteger(opts.reps) || opts.reps < 1) throw new Error("--reps must be a positive integer");
  if (!Number.isInteger(opts.par) || opts.par < 1) throw new Error("--par must be a positive integer");
  if (opts.maxUsd !== undefined && opts.maxUsd < 0) throw new Error("--max-usd must be zero or more");
  if (opts.spent < 0) throw new Error("--spent must be zero or more");
  return opts;
}

export function sourceConfigPath(): string {
  return process.env["KOICHI_USER_CONFIG"] || join(homedir(), ".koichi", "config.json");
}

export function withArmConfig<T>(
  armConfig: Record<string, unknown>,
  source: string,
  fn: (tempConfigPath: string) => Promise<T>,
): Promise<T> {
  return withTempConfig(armConfig, fn, source);
}

export function harnessCommit(root: string = HARNESS_ROOT): string {
  const res = git(root, ["rev-parse", "HEAD"]);
  return res.exitCode === 0 ? res.stdout.trim() || "unknown" : "unknown";
}

export interface RunContext {
  skills: SkillSpec[];
  model: string;
  sourceConfig: string;
  keep?: string;
  commit: string;
}

function configForArm(arm: string): Record<string, unknown> {
  return { skills: { hint: arm === "hint" } };
}

export interface OneRunResult {
  line: RunLine;
  stdout: string;
}

export async function runOne(planned: PlannedRun, ctx: RunContext): Promise<OneRunResult> {
  const task = planned.task;
  const runRoot = mkdtempSync(join(tmpdir(), "koichi-skill-eval-"));
  try {
    const ws = join(runRoot, "ws");
    const stateDir = join(runRoot, "state");
    const home = join(runRoot, "home");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    buildWorkspace(ws, task.files);
    if (planned.row === 2) {
      for (const skill of ctx.skills) materializeSkill(home, skill);
    } else if (planned.arm === "with" && task.skill !== null) {
      const spec = ctx.skills.find((s) => s.name === task.skill);
      if (spec === undefined) throw new Error(`skill "${task.skill}" is not in skills.json`);
      materializeSkill(home, spec);
    }
    seedSwitchedOffPartner(home, stateDir, ctx.skills);
    const partner = ctx.skills.find((s) => s.pairWith !== undefined)?.name ?? null;
    const argv = [
      process.execPath,
      join(HARNESS_ROOT, "bin", "koichi.ts"),
      "exec",
      "--no-daemon",
      "--json",
      "--project-root",
      ws,
      "--state-dir",
      stateDir,
      "--mode",
      "auto",
      "--approve",
      "deny",
      "--model",
      ctx.model,
      task.prompt,
    ];
    const result = await withArmConfig(configForArm(planned.arm), ctx.sourceConfig, async (tempConfig) => {
      const env = {
        ...process.env,
        KOICHI_USER_CONFIG: tempConfig,
        KOICHI_SKILLS_HOME: home,
        KOICHI_KEY_DIR: join(runRoot, "keys"),
        MSYS_NO_PATHCONV: "1",
        MSYS_NO_PATHFWD: "1",
      };
      const exec = await spawnExec(argv, { cwd: ws, env, timeoutMs: RUN_TIMEOUT_MS });
      const grade = await gradeWorkspace(ws, task.check);
      const facts = readDbFacts(join(stateDir, "harness.db"), partner);
      const stderrTail = exec.stderr.trim().split(/\r?\n/).filter((l) => l.length > 0).slice(-1)[0] ?? "";
      const error = exec.timedOut
        ? `timed out after ${RUN_TIMEOUT_MS} ms`
        : (facts.error ?? (exec.exitCode !== 0 ? stderrTail || `exec exited with code ${exec.exitCode}` : null));
      const opened = facts.opened;
      const line: RunLine = {
        row: planned.row,
        task: task.id,
        arm: planned.arm,
        rep: planned.rep,
        model: ctx.model,
        commit: ctx.commit,
        pass: grade.pass && error === null && exec.exitCode === 0,
        checksPassed: grade.passed,
        checksTotal: grade.total,
        opened,
        openedByRead: facts.openedByRead,
        hinted: facts.hinted,
        firstOpenedRight: task.skill === null ? null : opened[0] === task.skill,
        needless: task.skill === null ? opened.length > 0 : opened.some((name) => name !== task.skill),
        readSwitchedOff: facts.readSwitchedOff,
        readSwitchedOffRefused: facts.readSwitchedOffRefused,
        tokensIn: facts.tokensIn,
        tokensCached: facts.tokensCached,
        tokensOut: facts.tokensOut,
        costUsd: facts.readable ? facts.costUsd : null,
        modelCalls: facts.modelCalls,
        exitCode: exec.exitCode,
        timedOut: exec.timedOut,
        error,
        wallMs: exec.wallMs,
      };
      return { line, stdout: exec.stdout };
    });
    if (ctx.keep !== undefined) {
      writeKeep(ctx.keep, `${planned.row}-${task.id}-${planned.arm}-${planned.rep}`, ws, result.stdout);
    }
    return result;
  } finally {
    rmSync(runRoot, { recursive: true, force: true });
  }
}

function fmtUsd(value: number): string {
  return `$${value.toFixed(4)}`;
}

function progressLine(line: RunLine): string {
  const verdict = line.pass ? "pass" : "fail";
  const cost = line.costUsd === null ? "cost unknown" : fmtUsd(line.costUsd);
  const error = line.error === null ? "" : ` error: ${line.error.slice(0, 160)}`;
  return `row ${line.row} | ${line.task} | ${line.arm} | rep ${line.rep}: ${verdict} checks ${line.checksPassed}/${line.checksTotal} opened [${line.opened.join(", ")}] ${cost}${error}`;
}

export async function dryRun(opts: CliOptions): Promise<number> {
  const skills = loadSkills();
  const tasks = loadTasks();
  const rows: Array<1 | 2> = opts.row === undefined ? [1, 2] : [opts.row];
  for (const row of rows) {
    for (const p of planRuns(row, tasks, opts.reps, opts.only)) {
      console.log(`plan: row ${p.row} | ${p.task.id} | ${p.arm} | rep ${p.rep}`);
    }
  }
  let broken = 0;
  for (const task of tasks) {
    const root = mkdtempSync(join(tmpdir(), "koichi-skill-dry-"));
    try {
      const ws = join(root, "ws");
      const stateDir = join(root, "state");
      const home = join(root, "home");
      mkdirSync(stateDir, { recursive: true });
      mkdirSync(home, { recursive: true });
      buildWorkspace(ws, task.files);
      for (const skill of skills) materializeSkill(home, skill);
      seedSwitchedOffPartner(home, stateDir, skills);
      const grade = await gradeWorkspace(ws, task.check);
      const label = task.skill === null ? "no skill" : `skill ${task.skill}`;
      console.log(`dry ${task.id} (${label}): checks ${grade.passed}/${grade.total} ${grade.pass ? "PASSED" : "failed as expected"}`);
      if (grade.pass) {
        console.error(`dry: the untouched project passed the checks for ${task.id}`);
        broken += 1;
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  return broken === 0 ? 0 : 1;
}

async function realRun(opts: CliOptions): Promise<number> {
  if (opts.row === undefined) throw new Error("--row 1|2 is required");
  if (opts.out === undefined) throw new Error("--out <file.jsonl> is required");
  if (opts.model === undefined || opts.model.trim() === "") throw new Error("--model <id> is required");
  if (opts.maxUsd === undefined) throw new Error("--max-usd <n> is required");
  const row = opts.row;
  const outPath = resolve(opts.out);
  const model = opts.model;
  const maxUsd = opts.maxUsd;
  const skills = loadSkills();
  const tasks = loadTasks();
  if (opts.only !== undefined) {
    const known = new Set(tasks.map((t) => t.id));
    const unknown = opts.only.filter((id) => !known.has(id));
    if (unknown.length > 0) throw new Error(`unknown task id(s): ${unknown.join(", ")}`);
  }
  mkdirSync(dirname(outPath), { recursive: true });
  const existing = readLinesFile(outPath);
  const existingCosts = sumCosts(existing);
  if (existingCosts.hasUnknown) {
    console.error("error: the out file already has a run with unknown cost; refusing to continue because an unknown cost must not count as 0");
    return 1;
  }
  let spent = existingCosts.spent + opts.spent;
  let maxCostSeen = existingCosts.maxCost;
  const plan = planRuns(row, tasks, opts.reps, opts.only);
  const pending = pendingFrom(plan, existing, model);
  console.log(`planned ${plan.length} runs, ${plan.length - pending.length} already done, ${pending.length} to run, spent so far ${fmtUsd(spent)}, cap ${fmtUsd(maxUsd)}`);
  if (pending.length === 0) return 0;
  const sourceConfig = sourceConfigPath();
  const ctx: RunContext = {
    skills,
    model,
    sourceConfig,
    commit: harnessCommit(),
    ...(opts.keep !== undefined ? { keep: resolve(opts.keep) } : {}),
  };
  let index = 0;
  let active = 0;
  let stopping = false;
  let stopMessage: string | null = null;
  let stopCode = 0;
  let providerFailuresInRow = 0;
  let finish: () => void = () => {};
  const done = new Promise<void>((resolveDone) => {
    finish = resolveDone;
  });
  const maybeFinish = (): void => {
    if (active === 0 && (stopping || index >= pending.length)) finish();
  };
  const appendLine = (line: RunLine): void => {
    appendFileSync(outPath, `${JSON.stringify(line)}\n`, "utf8");
    console.log(progressLine(line));
  };
  const launch = (): void => {
    while (!stopping && active < opts.par && index < pending.length) {
      if (budgetWouldPass(spent, maxCostSeen, active, maxUsd)) {
        stopping = true;
        stopCode = 0;
        stopMessage =
          `money stop: spent ${fmtUsd(spent)} plus ${active + 1} run(s) in flight at the largest cost so far ${fmtUsd(maxCostSeen)} ` +
          `would pass --max-usd ${fmtUsd(maxUsd)}; not starting more runs`;
        break;
      }
      const planned = pending[index++]!;
      active += 1;
      void runOne(planned, ctx)
        .then(({ line }) => {
          appendLine(line);
          if (line.costUsd === null) {
            stopping = true;
            stopCode = 1;
            stopMessage = `unknown cost: the run row ${line.row} ${line.task} ${line.arm} rep ${line.rep} has no readable cost; stopping the whole run because an unknown cost must not count as 0`;
            return;
          }
          spent += line.costUsd;
          if (line.costUsd > maxCostSeen) maxCostSeen = line.costUsd;
          const streak = providerFailureStreak(providerFailuresInRow, line);
          providerFailuresInRow = streak.streak;
          if (streak.stop) {
            stopping = true;
            stopCode = 0;
            stopMessage = "provider failed three times in a row; stopping the run so the rest can be resumed later";
          }
        })
        .catch((err: unknown) => {
          stopping = true;
          stopCode = 1;
          stopMessage = `run row ${planned.row} ${planned.task.id} ${planned.arm} rep ${planned.rep} failed: ${err instanceof Error ? err.message : String(err)}`;
        })
        .finally(() => {
          active -= 1;
          if (!stopping) launch();
          maybeFinish();
        });
    }
    maybeFinish();
  };
  launch();
  await done;
  if (stopMessage !== null) {
    console.error(stopMessage);
    return stopCode;
  }
  return 0;
}

export async function runCli(argv: readonly string[]): Promise<number> {
  let opts: CliOptions;
  try {
    opts = parseRunArgs(argv);
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  try {
    if (opts.dry) return await dryRun(opts);
    return await realRun(opts);
  } catch (e) {
    console.error(`error: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
}

if (import.meta.main) {
  process.exit(await runCli(process.argv.slice(2)));
}
