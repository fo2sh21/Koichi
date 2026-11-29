import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gradeExercise, type GradeHooks, type SpawnResult } from "./grade.ts";
import { buildRetryPrompt, buildTryPrompt, loadSubset, prepareExercise, resolveExercises, type ExerciseSpec, type PreparedExercise } from "./prepare.ts";
import { polyKey, writeReport, type PolyReport, type PolyResult } from "./report.ts";
import type { DoctorJson, ExecEvent } from "../scenarios/types.ts";

export type { SpawnResult };
export type PolyMode = "auto" | "build" | "smart";

export interface PolyHooks extends GradeHooks {}

export interface RunPolyOpts {
  outDir: string;
  model?: string;
  lang?: string;
  only?: string[];
  tries: number;
  mode: PolyMode;
}

function rmQuiet(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
  }
}

export async function realPolySpawn(argv: string[], opts: { cwd?: string; timeoutMs: number }): Promise<SpawnResult> {
  const proc = Bun.spawn(argv, {
    cwd: opts.cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, KOICHI_USER_CONFIG: process.env.KOICHI_USER_CONFIG || join(homedir(), ".koichi", "config.json"), MSYS_NO_PATHCONV: "1", MSYS_NO_PATHFWD: "1" },
  });
  const timer = setTimeout(() => {
    try {
      proc.kill();
    } catch {
    }
  }, opts.timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return { exitCode, stdout, stderr };
}

export const realPolyHooks: PolyHooks = { spawn: realPolySpawn };

export function parseExecEvents(stdout: string): ExecEvent[] {
  const events: ExecEvent[] = [];
  for (const line of stdout.split("\n")) {
    const t = line.trim();
    if (t.length === 0) continue;
    try {
      const v = JSON.parse(t) as ExecEvent;
      if (v && v.method === "event" && v.params) events.push(v);
    } catch {
    }
  }
  return events;
}

export function execSessionIds(events: ExecEvent[]): string[] {
  const ids: string[] = [];
  for (const e of events) {
    const id = e.params.sessionId;
    if (typeof id === "string" && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function execToolCalls(events: ExecEvent[]): number {
  let calls = 0;
  for (const e of events) {
    const item = e.params.item as { type?: unknown } | undefined;
    if (item && item.type === "tool_call") calls += 1;
  }
  return calls;
}

export async function runDoctorFor(
  hooks: PolyHooks,
  harnessRoot: string,
  sessionId: string | null,
  stateDir: string,
  workDir: string,
): Promise<DoctorJson | null> {
  const bin = join(harnessRoot, "bin", "koichi.ts");
  const argv = [process.execPath, bin, "doctor"];
  if (sessionId !== null) argv.push(sessionId);
  argv.push("--json", "--state-dir", stateDir, "--project-root", workDir);
  try {
    const res = await hooks.spawn(argv, { timeoutMs: 60000 });
    const t = res.stdout.trim();
    if ((res.exitCode === 0 || res.exitCode === 1) && t.startsWith("{")) return JSON.parse(t) as DoctorJson;
  } catch {
  }
  return null;
}

export function execArgv(harnessRoot: string, workDir: string, stateDir: string, mode: PolyMode, model: string | undefined, prompt: string): string[] {
  const argv = [
    process.execPath,
    join(harnessRoot, "bin", "koichi.ts"),
    "exec",
    "--no-daemon",
    "--json",
    "--project-root",
    workDir,
    "--state-dir",
    stateDir,
    "--mode",
    mode,
    "--approve",
    "deny",
  ];
  if (model !== undefined) argv.push("--model", model);
  argv.push(prompt);
  return argv;
}

export interface ExerciseOutcome {
  result: PolyResult;
  doctor: DoctorJson | null;
}

export async function runExercise(
  spec: ExerciseSpec,
  opts: { model?: string; tries: number; mode: PolyMode; stateDir: string; harnessRoot: string },
  hooks: PolyHooks,
): Promise<ExerciseOutcome> {
  const started = Date.now();
  const prep: PreparedExercise = prepareExercise(spec.sourceDir, spec);
  const execExits: number[] = [];
  const execStderr: string[] = [];
  const doctors: DoctorJson[] = [];
  const modelCallsSoFar = (): number => doctors.reduce((a, d) => a + (d.totals?.modelCalls ?? 0), 0);
  let toolCalls = 0;
  let testChanged = false;
  let pass1 = false;
  let pass2 = false;
  let lastOutput = "";
  const maxRounds = opts.tries === 2 ? 2 : 1;
  let allowedRounds = maxRounds;
  let infraRetryUsed = false;
  for (let round = 0; round < allowedRounds; round++) {
    const prompt = round === 0 ? buildTryPrompt(prep) : buildRetryPrompt(prep, lastOutput);
    const exec = await hooks.spawn(execArgv(opts.harnessRoot, prep.workDir, opts.stateDir, opts.mode, opts.model, prompt), { timeoutMs: 600000 });
    execExits.push(exec.exitCode);
    execStderr.push(exec.stderr.slice(-2048));
    const events = parseExecEvents(exec.stdout);
    toolCalls += execToolCalls(events);
    const grade = await gradeExercise(prep, hooks);
    testChanged = testChanged || grade.testChanged;
    lastOutput = grade.output;
    if (round === 0) pass1 = grade.pass;
    else pass2 = grade.pass;
    const sessionIds = execSessionIds(events);
    if (sessionIds.length === 0) {
      const d = await runDoctorFor(hooks, opts.harnessRoot, null, opts.stateDir, prep.workDir);
      if (d !== null) doctors.push(d);
    } else {
      for (const id of sessionIds) {
        const d = await runDoctorFor(hooks, opts.harnessRoot, id, opts.stateDir, prep.workDir);
        if (d !== null) doctors.push(d);
      }
    }
    if (grade.pass) {
      pass2 = true;
      break;
    }
    if (!infraRetryUsed && exec.exitCode === 3 && modelCallsSoFar() === 0) {
      infraRetryUsed = true;
      allowedRounds = Math.max(allowedRounds, round + 2);
    }
  }
  let modelCalls = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let costUsd = 0;
  const findings: DoctorJson["findings"] = [];
  for (const d of doctors) {
    modelCalls += d.totals?.modelCalls ?? 0;
    tokensIn += d.totals?.tokensIn ?? 0;
    tokensOut += d.totals?.tokensOut ?? 0;
    costUsd += d.totals?.costUsd ?? 0;
    findings.push(...(d.findings ?? []));
  }
  if (toolCalls === 0) toolCalls = doctors.reduce((a, d) => a + (d.totals?.toolCalls ?? 0), 0);
  const merged: DoctorJson | null =
    doctors.length === 0
      ? null
      : {
          sessionId: doctors[0]!.sessionId,
          runIds: doctors.flatMap((d) => d.runIds),
          totals: doctors[0]!.totals,
          findings,
        };
  const wallMs = Date.now() - started;
  const keptDir = pass2 ? null : prep.workDir;
  const infraError = !pass2 && execExits.length > 0 && execExits[execExits.length - 1] === 3 && modelCalls === 0;
  if (pass2) {
    rmQuiet(prep.workDir);
    rmQuiet(dirname(prep.savedTestPath));
  }
  const result: PolyResult = {
    lang: spec.lang,
    name: spec.name,
    pass1,
    pass2,
    testChanged,
    execExits,
    execStderr,
    toolCalls,
    modelCalls,
    tokensIn,
    tokensOut,
    costUsd,
    wallMs,
    docErrors: findings.filter((f) => f.level === "error").length,
    docWarns: findings.filter((f) => f.level === "warn").length,
    keptDir,
    infraError,
  };
  return { result, doctor: merged };
}

export async function runAll(
  sourceDir: string,
  subsetPath: string,
  opts: RunPolyOpts,
  hooks: PolyHooks,
  harnessRoot: string,
): Promise<PolyReport & { jsonPath: string; mdPath: string; runRoot: string }> {
  const subset = loadSubset(subsetPath);
  const specs = resolveExercises(sourceDir, subset).filter(
    (s) => (opts.lang === undefined || s.lang === opts.lang) && (opts.only === undefined || opts.only.includes(s.name)),
  );
  const runRoot = mkdtempSync(join(tmpdir(), "koichi-poly-run-"));
  const stateDir = join(runRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  const report: PolyReport = { results: [], doctorById: {} };
  for (const spec of specs) {
    console.log(`--- polyglot ${spec.lang}/${spec.name}`);
    const { result, doctor } = await runExercise(spec, { model: opts.model, tries: opts.tries, mode: opts.mode, stateDir, harnessRoot }, hooks);
    report.results.push(result);
    report.doctorById[polyKey(spec.lang, spec.name)] = doctor;
    console.log(`--- ${spec.lang}/${spec.name}: ${result.pass2 ? "pass" : result.infraError ? "INFRA" : "FAIL"} (pass@1 ${result.pass1}, exits ${result.execExits.join(",")})`);
  }
  const { jsonPath, mdPath } = writeReport(opts.outDir, report);
  return { ...report, jsonPath, mdPath, runRoot };
}
