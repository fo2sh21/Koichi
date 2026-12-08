import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadRepos, prepareRepo } from "./repos.ts";
import { copyGradeFiles, realGraphSpawn, type GraphSpawn } from "./run-task.ts";
import { loadRepoTasks, resolveTestCmd, taskDirFor, taskWsSetup, type GraphTask } from "./tasks.ts";
import { cleanupWorkspace, createWorkspace } from "./workspace.ts";

export interface VerifyResult {
  taskId: string;
  ok: boolean;
  notes: string[];
}

export interface VerifyOpts {
  task: GraphTask;
  taskDir: string;
  baseDir: string;
  commit: string;
  shared?: string[];
  wsSetup?: string[][];
  spawn?: GraphSpawn;
}

async function gitLines(spawn: GraphSpawn, argv: string[], ws: string): Promise<string> {
  const r = await spawn(argv, { cwd: ws, timeoutMs: 60000 });
  if (r.exitCode !== 0) throw new Error(`${argv.join(" ")} failed: ${r.stderr.slice(0, 300)}`);
  return r.stdout;
}

async function runTestCmd(spawn: GraphSpawn, task: GraphTask, ws: string): Promise<boolean> {
  const cmd = resolveTestCmd(task.test?.cmd ?? [], ws);
  const r = await spawn(cmd, { cwd: ws, timeoutMs: (task.test?.timeoutSec ?? 60) * 1000 });
  return r.exitCode === 0 && !r.timedOut;
}

export async function verifyTask(opts: VerifyOpts): Promise<VerifyResult> {
  const notes: string[] = [];
  const spawn = opts.spawn ?? realGraphSpawn;
  const shared = opts.shared ?? [];
  const fail = (msg: string): VerifyResult => {
    notes.push(msg);
    return { taskId: opts.task.id, ok: false, notes };
  };
  if (opts.task.kind === "question") {
    const ws = await createWorkspace(opts.task.id, 0, { baseDir: opts.baseDir, commit: opts.commit, shared, taskDir: opts.taskDir, applyPatch: false });
    try {
      for (const g of opts.task.gold.files) {
        if (!existsSync(join(ws.dir, g))) return fail(`gold file missing from export: ${g}`);
      }
      return { taskId: opts.task.id, ok: true, notes };
    } finally {
      notes.push(...await cleanupWorkspace(ws));
    }
  }
  if (opts.task.test === undefined) return fail("non-question task needs test");
  const make = (runIndex: number, applyPatch: boolean) => createWorkspace(opts.task.id, runIndex, {
    baseDir: opts.baseDir, commit: opts.commit, shared, taskDir: opts.taskDir, applyPatch, wsSetup: [...(opts.wsSetup ?? []), ...taskWsSetup(opts.task, opts.taskDir)],
  });
  const setup = await make(0, true);
  try {
    const log = await gitLines(spawn, ["git", "log", "--all", "--oneline"], setup.dir);
    if (log.trim().split("\n").filter((l) => l.trim().length > 0).length !== 1) return fail("setup workspace must hold exactly one commit");
    const status = await gitLines(spawn, ["git", "status", "--porcelain"], setup.dir);
    if (status.trim() !== "") return fail(`setup workspace status not clean: ${status.slice(0, 200)}`);
    copyGradeFiles(opts.taskDir, setup.dir);
    if (await runTestCmd(spawn, opts.task, setup.dir)) return fail("test cmd must fail with setup.patch");
  } finally {
    notes.push(...await cleanupWorkspace(setup));
  }
  const solution = join(opts.taskDir, "solution.patch");
  const hasSolution = existsSync(solution);
  const solved = await make(1, hasSolution);
  try {
    if (hasSolution) {
      const applied = await spawn(["git", "apply", "--whitespace=nowarn", solution], { cwd: solved.dir, timeoutMs: 60000 });
      if (applied.exitCode !== 0) return fail(`solution.patch failed to apply: ${applied.stderr.slice(0, 300)}`);
    }
    copyGradeFiles(opts.taskDir, solved.dir);
    if (!(await runTestCmd(spawn, opts.task, solved.dir))) {
      return fail(hasSolution ? "test cmd must pass with solution.patch" : "test cmd must pass without setup.patch");
    }
    return { taskId: opts.task.id, ok: true, notes };
  } finally {
    notes.push(...await cleanupWorkspace(solved));
  }
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

if (import.meta.main) {
  const graphDir = import.meta.dir;
  const harnessRoot = join(graphDir, "..", "..");
  const onlyRepo = arg("--repo");
  const onlyTasks = arg("--task")?.split(",");
  const repos = loadRepos(graphDir);
  let tasks = loadRepoTasks(graphDir);
  if (onlyRepo !== undefined) tasks = tasks.filter((t) => t.repo === onlyRepo);
  if (onlyTasks !== undefined) tasks = tasks.filter((t) => onlyTasks.includes(t.id));
  let failed = 0;
  for (const task of tasks) {
    const cfg = repos[task.repo];
    if (cfg === undefined) {
      console.log(`FAIL ${task.repo}/${task.id}: unknown repo`);
      failed += 1;
      continue;
    }
    let base: string;
    let commit: string;
    if (cfg.self === true) {
      base = harnessRoot;
      commit = task.commit!;
    } else {
      const prepared = await prepareRepo(task.repo, { graphDir, harnessRoot });
      base = prepared.dir;
      commit = task.commit ?? prepared.commit ?? cfg.commit!;
    }
    const r = await verifyTask({ task, taskDir: taskDirFor(graphDir, task), baseDir: base, commit, shared: cfg.shared ?? [], wsSetup: cfg.wsSetup ?? [] });
    console.log(`${r.ok ? "pass" : "FAIL"} ${task.repo}/${task.id}${r.ok ? "" : ` :: ${r.notes.join("; ")}`}`);
    if (!r.ok) failed += 1;
  }
  if (failed > 0) process.exit(1);
}
