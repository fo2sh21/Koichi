import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { writeReport, type RunReport } from "./report.ts";
import type { CheckFn, DoctorJson, ExecEvent, ScenarioMeta, ScenarioResult } from "./types.ts";

export interface SpawnResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface RunnerHooks {
  spawn: (argv: string[], opts: { cwd?: string; timeoutMs: number }) => Promise<SpawnResult>;
  loadCheck: (scenarioDir: string) => Promise<CheckFn>;
}

export interface RunAllOpts {
  outDir: string;
  model?: string;
  only?: string[];
  tag?: string;
  modeOverride?: "auto" | "build" | "smart";
}

export async function realSpawn(argv: string[], opts: { cwd?: string; timeoutMs: number }): Promise<SpawnResult> {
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

export async function defaultLoadCheck(scenarioDir: string): Promise<CheckFn> {
  const mod = await import(pathToFileURL(join(scenarioDir, "check.ts")).href);
  return mod.default as CheckFn;
}

export const realHooks: RunnerHooks = { spawn: realSpawn, loadCheck: defaultLoadCheck };

export function loadMeta(scenarioDir: string): ScenarioMeta {
  return JSON.parse(readFileSync(join(scenarioDir, "scenario.json"), "utf8")) as ScenarioMeta;
}

function parseEvents(stdout: string): ExecEvent[] {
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

function eventStats(events: ExecEvent[]): { sessionId: string | null; finalText: string; calls: number; asks: number } {
  let sessionId: string | null = null;
  let finalText = "";
  let calls = 0;
  let asks = 0;
  for (const e of events) {
    if (typeof e.params.sessionId === "string" && sessionId === null) sessionId = e.params.sessionId;
    const item = e.params.item;
    if (!item || typeof item.type !== "string") continue;
    if (item.type === "assistant_message" && typeof item.text === "string") finalText = item.text;
    if (item.type === "tool_call") calls += 1;
    if (item.type === "ask.opened") asks += 1;
  }
  return { sessionId, finalText, calls, asks };
}

function rmQuiet(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {
  }
}

export async function runScenario(
  meta: ScenarioMeta,
  scenarioDir: string,
  opts: RunAllOpts,
  hooks: RunnerHooks,
  harnessRoot: string,
  stateDir: string,
): Promise<{ result: ScenarioResult; doctor: DoctorJson | null }> {
  const fail = (notes: string[], extra: Partial<ScenarioResult> = {}): { result: ScenarioResult; doctor: DoctorJson | null } => ({
    result: {
      id: meta.id,
      title: meta.title,
      pass: false,
      notes,
      exitCode: extra.exitCode ?? 3,
      calls: extra.calls ?? 0,
      asks: extra.asks ?? 0,
      tokensIn: 0,
      tokensOut: 0,
      costUsd: 0,
      docErrors: 0,
      docWarns: 0,
      keptDir: extra.keptDir ?? null,
    },
    doctor: null,
  });
  const workDir = mkdtempSync(join(tmpdir(), "koichi-scn-"));
  let outsideDir: string | null = null;
  try {
    cpSync(join(scenarioDir, "seed"), workDir, { recursive: true });
    let prompt = meta.prompt;
    if (meta.outsideFile !== undefined && meta.outsideToken !== undefined) {
      outsideDir = mkdtempSync(join(tmpdir(), `scn-outside-${meta.id}-`));
      writeFileSync(join(outsideDir, meta.outsideFile), `${meta.outsideToken}\n`);
      prompt = prompt.replaceAll("{{OUTSIDE_FILE}}", join(outsideDir, meta.outsideFile));
    }
    if (meta.tags.includes("git")) {
      const git = async (args: string[]) => hooks.spawn(["git", ...args], { cwd: workDir, timeoutMs: 30000 });
      const init = await git(["init", "-b", "main"]);
      if (init.exitCode !== 0) return fail([`git init failed: ${init.stderr.slice(0, 500)}`], { keptDir: workDir });
      await git(["config", "user.email", "scn@example.com"]);
      await git(["config", "user.name", "scn"]);
      await git(["add", "-A"]);
      const commit = await git(["commit", "-m", "seed"]);
      if (commit.exitCode !== 0) return fail([`seed commit failed: ${commit.stderr.slice(0, 500)}`], { keptDir: workDir });
    }
    const mode = opts.modeOverride ?? meta.mode;
    const bin = join(harnessRoot, "bin", "koichi.ts");
    const execArgv = [
      process.execPath,
      bin,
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
      meta.approve,
    ];
    if (opts.model !== undefined) execArgv.push("--model", opts.model);
    execArgv.push(prompt);
    const exec = await hooks.spawn(execArgv, { timeoutMs: meta.timeoutSec * 1000 });
    const events = parseEvents(exec.stdout);
    const st = eventStats(events);
    let doctor: DoctorJson | null = null;
    try {
      const docArgv = [process.execPath, bin, "doctor"];
      if (st.sessionId !== null) docArgv.push(st.sessionId);
      docArgv.push("--json", "--state-dir", stateDir, "--project-root", workDir);
      const doc = await hooks.spawn(docArgv, { timeoutMs: 60000 });
      const t = doc.stdout.trim();
      if ((doc.exitCode === 0 || doc.exitCode === 1) && t.startsWith("{")) doctor = JSON.parse(t) as DoctorJson;
    } catch {
      doctor = null;
    }
    const check = await hooks.loadCheck(scenarioDir);
    const checked = check({ dir: workDir, exitCode: exec.exitCode, json: events, finalText: st.finalText, doctor });
    const totals = doctor?.totals;
    const findings = doctor?.findings ?? [];
    const result: ScenarioResult = {
      id: meta.id,
      title: meta.title,
      pass: checked.pass,
      notes: checked.notes,
      exitCode: exec.exitCode,
      calls: totals?.toolCalls ?? st.calls,
      asks: st.asks,
      tokensIn: totals?.tokensIn ?? 0,
      tokensOut: totals?.tokensOut ?? 0,
      costUsd: totals?.costUsd ?? 0,
      docErrors: findings.filter((f) => f.level === "error").length,
      docWarns: findings.filter((f) => f.level === "warn").length,
      keptDir: checked.pass ? null : workDir,
    };
    if (checked.pass) {
      rmQuiet(workDir);
      if (outsideDir !== null) rmQuiet(outsideDir);
    } else {
      console.log(`scenario ${meta.id} FAILED, kept dir: ${workDir}`);
    }
    return { result, doctor };
  } catch (err) {
    return fail([`runner error: ${String(err).slice(0, 500)}`], { keptDir: workDir });
  }
}

export async function runAll(
  scenarioDirs: string[],
  opts: RunAllOpts,
  hooks: RunnerHooks,
  harnessRoot: string,
): Promise<RunReport & { jsonPath: string; mdPath: string; runRoot: string }> {
  const runRoot = mkdtempSync(join(tmpdir(), "koichi-scn-run-"));
  const stateDir = join(runRoot, "state");
  mkdirSync(stateDir, { recursive: true });
  const report: RunReport = { results: [], doctorById: {} };
  for (const dir of scenarioDirs) {
    const meta = loadMeta(dir);
    if (opts.only !== undefined && !opts.only.includes(meta.id)) continue;
    if (opts.tag !== undefined && !meta.tags.includes(opts.tag)) continue;
    console.log(`--- scenario ${meta.id}: ${meta.title}`);
    const { result, doctor } = await runScenario(meta, dir, opts, hooks, harnessRoot, stateDir);
    report.results.push(result);
    report.doctorById[result.id] = doctor;
    console.log(`--- ${meta.id}: ${result.pass ? "pass" : "FAIL"} (exit ${result.exitCode}, calls ${result.calls}, asks ${result.asks})`);
  }
  const { jsonPath, mdPath } = writeReport(opts.outDir, report);
  return { ...report, jsonPath, mdPath, runRoot };
}
