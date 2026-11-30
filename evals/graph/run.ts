import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadArms } from "./arms.ts";
import { loadRepos, prepareRepo } from "./repos.ts";
import { ensureStateDir, runTask, type GraphSpawn, type RunResult } from "./run-task.ts";
import { loadRepoTasks, taskDirFor, type GraphTask } from "./tasks.ts";
import type { WorkspaceHandle } from "./workspace.ts";
import { writeReport } from "./report.ts";

export interface BatchOpts {
  arms: string[];
  repo?: string;
  taskIds?: string[];
  runs: number;
  model?: string;
  out: string;
  keepFailed?: boolean;
  dryRun?: boolean;
  maxCost: number;
}

export interface BatchDeps {
  graphDir?: string;
  harnessRoot?: string;
  spawn?: GraphSpawn;
  prepare?: (name: string) => Promise<{ dir: string; commit: string | null }>;
  makeWorkspace?: (task: GraphTask) => Promise<WorkspaceHandle & { notes: string[] }>;
  sourceConfigPath?: string;
  runOne?: (triple: { task: GraphTask; armId: string; runIndex: number }, ctx: BatchCtx) => Promise<RunResult>;
}

export interface BatchCtx {
  stateDir: string;
  harnessRoot: string;
  outDir: string;
}

export interface Triple {
  task: GraphTask;
  armId: string;
  runIndex: number;
}

function resultsPath(outDir: string): string {
  return join(outDir, "results.jsonl");
}

export function readFinished(outDir: string): Set<string> {
  const done = new Set<string>();
  const file = resultsPath(outDir);
  if (!existsSync(file)) return done;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (t.length === 0) continue;
    try {
      const r = JSON.parse(t) as RunResult;
      done.add(`${r.taskId} ${r.arm} ${r.runIndex}`);
    } catch {
    }
  }
  return done;
}

export function costSoFar(outDir: string): number {
  let sum = 0;
  const file = resultsPath(outDir);
  if (!existsSync(file)) return sum;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (t.length === 0) continue;
    try {
      sum += (JSON.parse(t) as RunResult).costUsd ?? 0;
    } catch {
    }
  }
  return sum;
}

export interface BatchResult {
  results: RunResult[];
  outDir: string;
  stoppedEarly: string | null;
}

export async function runBatch(opts: BatchOpts, deps: BatchDeps = {}): Promise<BatchResult> {
  const graphDir = deps.graphDir ?? import.meta.dir;
  const harnessRoot = deps.harnessRoot ?? join(graphDir, "..", "..");
  const arms = loadArms(graphDir).filter((a) => opts.arms.includes(a.id));
  const missing = opts.arms.filter((id) => !arms.some((a) => a.id === id));
  if (missing.length > 0) throw new Error(`unknown arm(s): ${missing.join(", ")}`);
  let tasks = loadRepoTasks(graphDir);
  if (opts.repo !== undefined) tasks = tasks.filter((t) => t.repo === opts.repo);
  if (opts.taskIds !== undefined) tasks = tasks.filter((t) => opts.taskIds!.includes(t.id));
  const prepare = deps.prepare ?? ((name: string) => prepareRepo(name, { graphDir, harnessRoot }));
  const repos = loadRepos(graphDir);
  const bases = new Map<string, { dir: string; commit: string | null }>();
  for (const t of tasks) {
    if (!bases.has(t.repo)) bases.set(t.repo, await prepare(t.repo));
  }
  const plan: Triple[] = [];
  for (const task of tasks) {
    for (const arm of arms) {
      for (let runIndex = 0; runIndex < opts.runs; runIndex += 1) {
        plan.push({ task, armId: arm.id, runIndex });
      }
    }
  }
  mkdirSync(opts.out, { recursive: true });
  if (opts.dryRun === true) {
    for (const p of plan) console.log(`plan: ${p.task.repo}/${p.task.id} arm=${p.armId} run=${p.runIndex}`);
    for (const [repo, b] of [...bases].sort()) {
      const cfg = repos[repo];
      console.log(`prepared: ${repo} dir=${b.dir} commit=${b.commit ?? cfg?.commit ?? "(task)"} shared=${(cfg?.shared ?? []).join(",")}`);
    }
    return { results: [], outDir: opts.out, stoppedEarly: null };
  }
  const done = readFinished(opts.out);
  const stateDir = ensureStateDir(opts.out);
  const ctx: BatchCtx = { stateDir, harnessRoot, outDir: opts.out };
  const results: RunResult[] = [];
  let stoppedEarly: string | null = null;
  const armById = new Map(arms.map((a) => [a.id, a]));
  for (const p of plan) {
    if (done.has(`${p.task.id} ${p.armId} ${p.runIndex}`)) continue;
    const base = bases.get(p.task.repo)!;
    const cfg = repos[p.task.repo];
    const commit = base.commit ?? p.task.commit;
    if (commit === undefined) throw new Error(`no commit for self task ${p.task.repo}/${p.task.id}`);
    let result: RunResult;
    if (deps.runOne !== undefined) {
      result = await deps.runOne(p, ctx);
    } else {
      result = await runTask({
        task: p.task, arm: armById.get(p.armId)!, runIndex: p.runIndex, model: opts.model,
        baseDir: base.dir, commit, taskDir: taskDirFor(graphDir, p.task),
        stateDir, harnessRoot, shared: cfg?.shared ?? [], wsSetup: cfg?.wsSetup ?? [],
        keepFailed: opts.keepFailed, spawn: deps.spawn, sourceConfigPath: deps.sourceConfigPath,
        makeWorkspace: deps.makeWorkspace === undefined ? undefined : () => deps.makeWorkspace!(p.task),
      });
    }
    results.push(result);
    appendFileSync(resultsPath(opts.out), `${JSON.stringify(result)}\n`);
    console.log(`--- ${p.task.id} arm=${p.armId} run=${p.runIndex}: ${result.success ? "solved" : "FAIL"} (cost $${result.costUsd.toFixed(4)})`);
    if (result.sharedDirty) {
      stoppedEarly = `shared dir dirty after ${p.task.id}, stopping batch to avoid contamination`;
      console.log(stoppedEarly);
      break;
    }
    if (costSoFar(opts.out) >= opts.maxCost) {
      stoppedEarly = `max cost $${opts.maxCost} reached, stopping batch`;
      console.log(stoppedEarly);
      break;
    }
  }
  writeReport(opts.out, [...loadAllResults(opts.out)]);
  return { results, outDir: opts.out, stoppedEarly };
}

export function loadAllResults(outDir: string): RunResult[] {
  const out: RunResult[] = [];
  const file = resultsPath(outDir);
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const t = line.trim();
    if (t.length === 0) continue;
    try {
      out.push(JSON.parse(t) as RunResult);
    } catch {
    }
  }
  return out;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function argList(name: string): string[] | undefined {
  const v = arg(name);
  return v === undefined ? undefined : v.split(",");
}

function has(name: string): boolean {
  return process.argv.includes(name);
}

const graphDir = import.meta.dir;
const armIds = argList("--arm") ?? ["baseline"];
if (import.meta.main) {
  const batch = await runBatch(
    {
      arms: armIds,
      repo: arg("--repo"),
      taskIds: argList("--task"),
      runs: arg("--runs") === undefined ? 1 : Number(arg("--runs")),
      model: arg("--model"),
      out: arg("--out") ?? join(graphDir, "out", new Date().toISOString().replace(/[:.]/g, "-")),
      keepFailed: has("--keep-failed"),
      dryRun: has("--dry-run"),
      maxCost: arg("--max-cost") === undefined ? 2 : Number(arg("--max-cost")),
    },
    { graphDir },
  );
  console.log(`out: ${batch.outDir}`);
  if (!has("--dry-run")) {
    const failed = batch.results.filter((r) => !r.success);
    if (failed.length > 0) {
      console.log(`failed: ${failed.map((r) => `${r.taskId}/${r.arm}/${r.runIndex}`).join(", ")}`);
      process.exit(1);
    }
  }
}
