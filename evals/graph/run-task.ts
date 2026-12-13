import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Arm } from "./arms.ts";
import { withTempConfig } from "./arms.ts";
import type { GraphTask } from "./tasks.ts";
import { gradeDir, resolveTestCmd, taskWsSetup } from "./tasks.ts";
import { loadRecallValues, scoreRecall, sessionRunIds, toolCallsFromDb, type RecallScore } from "./recall-grade.ts";
import type { DoctorJson, ExecEvent } from "../scenarios/types.ts";
import { cleanupWorkspace, createWorkspace, fingerprintShared, type WorkspaceHandle } from "./workspace.ts";

export interface GraphSpawnOpts {
  cwd?: string;
  timeoutMs: number;
  env?: Record<string, string>;
}

export interface GraphSpawnResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type GraphSpawn = (argv: string[], opts: GraphSpawnOpts) => Promise<GraphSpawnResult>;

export async function realGraphSpawn(argv: string[], opts: GraphSpawnOpts): Promise<GraphSpawnResult> {
  const proc = Bun.spawn(argv, {
    cwd: opts.cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, MSYS_NO_PATHCONV: "1", MSYS_NO_PATHFWD: "1", ...opts.env },
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
    }
  }, opts.timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  return { exitCode, stdout, stderr, timedOut };
}

export interface RunResult {
  taskId: string;
  repo: string;
  arm: string;
  runIndex: number;
  model: string | null;
  refQuestion: boolean;
  harnessCommit: string;
  exitCode: number;
  timedOut: boolean;
  success: boolean;
  endedOnAsk: boolean;
  goldRecall: number;
  edited: string[];
  firstGoldTurn: number | null;
  asks: number;
  modelCalls: number;
  toolCalls: number;
  toolCallsByTool: Record<string, number>;
  tokensIn: number;
  tokensCached: number;
  tokensNew: number;
  tokensOut: number;
  costUsd: number;
  wallTimeMs: number;
  doctorOk: boolean;
  sharedDirty: boolean;
  notes: string[];
  startedAt: string;
  recall?: RecallScore;
}

export function parseEvents(stdout: string): ExecEvent[] {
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

export function finalAssistantText(events: ExecEvent[]): string {
  let text = "";
  for (const e of events) {
    const item = e.params.item;
    if (item && item["type"] === "assistant_message" && typeof item["text"] === "string") text = item["text"] as string;
  }
  return text;
}

export function sessionOf(events: ExecEvent[]): string | null {
  for (const e of events) {
    if (typeof e.params.sessionId === "string") return e.params.sessionId;
  }
  return null;
}

export function countAsks(events: ExecEvent[]): number {
  let n = 0;
  for (const e of events) {
    if (e.params.item && e.params.item["type"] === "ask.opened") n += 1;
  }
  return n;
}

export function countToolCalls(events: ExecEvent[]): number {
  let n = 0;
  for (const e of events) {
    if (e.params.item && e.params.item["type"] === "tool_call") n += 1;
  }
  return n;
}

export function computeEdited(diffOut: string, untrackedOut: string, shared: string[]): string[] {
  const names = new Set<string>();
  for (const raw of `${diffOut}\n${untrackedOut}`.split("\n")) {
    const line = raw.trim().replaceAll("\r", "");
    if (line.length === 0) continue;
    const fwd = line.replaceAll("\\", "/");
    if (shared.some((d) => fwd === d || fwd.startsWith(`${d}/`))) continue;
    names.add(fwd);
  }
  return [...names].sort();
}

export function goldRecall(edited: string[], goldFiles: string[]): number {
  if (goldFiles.length === 0) return 1;
  const have = new Set(edited);
  let hit = 0;
  for (const g of goldFiles) {
    if (have.has(g)) hit += 1;
  }
  return hit / goldFiles.length;
}

export function questionRecall(finalText: string, goldFiles: string[]): number {
  if (goldFiles.length === 0) return 1;
  let hit = 0;
  for (const g of goldFiles) {
    if (finalText.includes(g) || finalText.includes(g.replaceAll("/", "\\"))) hit += 1;
  }
  return hit / goldFiles.length;
}

export function firstGoldTurn(events: ExecEvent[], goldFiles: string[]): number | null {
  const variants = new Map<string, string[]>();
  for (const g of goldFiles) variants.set(g, [g, g.split("/").join("\\\\")]);
  let turn = 0;
  for (const e of events) {
    const item = e.params.item;
    if (!item || item["type"] !== "tool_call") continue;
    turn += 1;
    const text = JSON.stringify(item["args"] ?? item);
    for (const cands of variants.values()) {
      if (cands.some((c) => text.includes(c))) return turn;
    }
  }
  return null;
}

export function questionSuccess(finalText: string, mustInclude: string[]): boolean {
  const lower = finalText.toLowerCase();
  return mustInclude.every((s) => lower.includes(s.toLowerCase()));
}

export function copyGradeFiles(taskDir: string, ws: string): boolean {
  const grade = gradeDir(taskDir);
  if (!existsSync(grade)) return false;
  cpSync(grade, ws, { recursive: true });
  return true;
}

export function parseDoctor(stdout: string, exitCode: number): DoctorJson | null {
  const t = stdout.trim();
  if ((exitCode === 0 || exitCode === 1) && t.startsWith("{")) {
    try {
      return JSON.parse(t) as DoctorJson;
    } catch {
      return null;
    }
  }
  return null;
}

export interface RunTaskOpts {
  task: GraphTask;
  arm: Arm;
  runIndex: number;
  model?: string;
  baseDir: string;
  commit: string;
  taskDir: string;
  stateDir: string;
  harnessRoot: string;
  shared: string[];
  wsSetup: string[][];
  keepFailed?: boolean;
  spawn?: GraphSpawn;
  sourceConfigPath?: string;
  makeWorkspace?: (applyPatch: boolean) => Promise<WorkspaceHandle & { notes: string[] }>;
  harnessCommit?: string;
  now?: () => string;
}

export async function runTask(opts: RunTaskOpts): Promise<RunResult> {
  const spawn = opts.spawn ?? realGraphSpawn;
  const startedAt = (opts.now ?? (() => new Date().toISOString()))();
  const wallStart = Date.now();
  const notes: string[] = [];
  const fail = (extra: Partial<RunResult>): RunResult => ({
    taskId: opts.task.id, repo: opts.task.repo, arm: opts.arm.id, runIndex: opts.runIndex,
    model: opts.model ?? null, refQuestion: opts.task.refQuestion, harnessCommit: opts.harnessCommit ?? "unknown",
    exitCode: extra.exitCode ?? 3, timedOut: extra.timedOut ?? false, success: false, endedOnAsk: extra.endedOnAsk ?? false,
    goldRecall: extra.goldRecall ?? 0, edited: extra.edited ?? [], firstGoldTurn: extra.firstGoldTurn ?? null, asks: extra.asks ?? 0,
    modelCalls: 0, toolCalls: extra.toolCalls ?? 0, toolCallsByTool: {}, tokensIn: 0, tokensCached: 0, tokensNew: 0,
    tokensOut: 0, costUsd: 0, wallTimeMs: Date.now() - wallStart, doctorOk: false,
    sharedDirty: extra.sharedDirty ?? false, notes, startedAt,
  });
  let harnessCommit = opts.harnessCommit ?? "unknown";
  if (opts.harnessCommit === undefined) {
    try {
      const r = await spawn(["git", "rev-parse", "HEAD"], { cwd: opts.harnessRoot, timeoutMs: 30000 });
      if (r.exitCode === 0) harnessCommit = r.stdout.trim().split("\n")[0] ?? "unknown";
    } catch {
    }
  }
  const fpBefore = fingerprintShared(opts.baseDir, opts.shared);
  let ws: (WorkspaceHandle & { notes: string[] }) | null = null;
  try {
    ws = opts.makeWorkspace !== undefined
      ? await opts.makeWorkspace(true)
      : await createWorkspace(opts.task.id, opts.runIndex, {
        baseDir: opts.baseDir, commit: opts.commit, shared: opts.shared,
        taskDir: opts.taskDir, wsSetup: [...opts.wsSetup, ...taskWsSetup(opts.task, opts.taskDir)],
        run: (argv, cwd) => spawn(argv, { cwd, timeoutMs: 300000 }).then((r) => ({ exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr })),
      });
  } catch (err) {
    notes.push(`workspace failed: ${String(err).slice(0, 500)}`);
    const r = fail({});
    r.harnessCommit = harnessCommit;
    return r;
  }
  notes.push(...ws.notes);
  const wsDir = ws.dir;
  try {
    return await withTempConfig(opts.arm.config, async (tmpCfg) => {
      const armEnv = Object.fromEntries(Object.entries(opts.arm.env ?? {}).map(([k, v]) => [k, v.replaceAll("{harnessRoot}", opts.harnessRoot.replaceAll("\\", "/"))]));
      const env = { ...armEnv, KOICHI_USER_CONFIG: tmpCfg, KOICHI_KEY_DIR: join(opts.stateDir, "keys") };
      const bin = join(opts.harnessRoot, "bin", "koichi.ts");
      const execArgv = [process.execPath, bin, "exec", "--no-daemon", "--json", "--project-root", wsDir, "--state-dir", opts.stateDir, "--mode", "auto", "--approve", "none"];
      if (opts.model !== undefined) execArgv.push("--model", opts.model);
      execArgv.push(opts.task.prompt);
      const exec = await spawn(execArgv, { timeoutMs: opts.task.timeoutSec * 1000, env });
      const events = parseEvents(exec.stdout);
      if (exec.exitCode !== 0 && exec.stderr.trim() !== "") notes.push(`exec exit ${exec.exitCode}: ${exec.stderr.trim().slice(-500)}`);
      const finalText = finalAssistantText(events);
      const asks = countAsks(events);
      const endedOnAsk = asks > 0;
      const docArgv = [process.execPath, bin, "doctor"];
      const sessionId = sessionOf(events);
      if (sessionId !== null) docArgv.push(sessionId);
      docArgv.push("--json", "--state-dir", opts.stateDir, "--project-root", wsDir);
      let doctor: DoctorJson | null = null;
      try {
        const doc = await spawn(docArgv, { timeoutMs: 60000, env });
        doctor = parseDoctor(doc.stdout, doc.exitCode);
      } catch {
        doctor = null;
      }
      let edited: string[] = [];
      try {
        const diff = await spawn(["git", "diff", "--name-only", "HEAD"], { cwd: wsDir, timeoutMs: 60000 });
        const untracked = await spawn(["git", "ls-files", "--others", "--exclude-standard"], { cwd: wsDir, timeoutMs: 60000 });
        if (diff.exitCode === 0 && untracked.exitCode === 0) edited = computeEdited(diff.stdout, untracked.stdout, opts.shared);
        else notes.push("edited listing failed");
      } catch {
        notes.push("edited listing threw");
      }
      let recall: RecallScore | undefined;
      if (opts.task.recall !== undefined && sessionId !== null) {
        try {
          const db = new Database(join(opts.stateDir, "harness.db"), { readonly: true });
          try {
            const calls = toolCallsFromDb(db, sessionRunIds(db, sessionId));
            recall = scoreRecall(opts.task.recall, await loadRecallValues(opts.taskDir, wsDir), finalText, calls, wsDir);
          } finally {
            db.close();
          }
        } catch (err) {
          notes.push(`recall grading failed: ${String(err).slice(0, 300)}`);
        }
      }
      copyGradeFiles(opts.taskDir, wsDir);
      const firstGold = firstGoldTurn(events, opts.task.gold.files);
      const execOk = exec.exitCode === 0 && !exec.timedOut && events.length > 0;
      let success: boolean;
      if (opts.task.kind === "question") {
        success = execOk && questionSuccess(finalText, opts.task.answer?.mustInclude ?? []);
      } else {
        const cmd = resolveTestCmd(opts.task.test?.cmd ?? [], wsDir);
        const t = await spawn(cmd, { cwd: wsDir, timeoutMs: (opts.task.test?.timeoutSec ?? 60) * 1000 });
        success = t.exitCode === 0 && !t.timedOut && execOk;
        if (!execOk) notes.push(`exec did not complete (exit ${exec.exitCode}${exec.timedOut ? ", timed out" : ""}); ignoring test outcome`);
        if (t.timedOut) notes.push("test cmd timed out");
        if (!success) notes.push(`test exit ${t.exitCode}: ${(t.stdout + t.stderr).trim().slice(-800)}`);
        if (opts.task.answer !== undefined && !questionSuccess(finalText, opts.task.answer.mustInclude)) {
          success = false;
          notes.push("final answer misses a required item");
        }
      }
      const fpAfter = fingerprintShared(opts.baseDir, opts.shared);
      const sharedDirty = fpAfter !== fpBefore;
      if (sharedDirty) notes.push("base shared dir changed during run");
      const totals = doctor?.totals;
      const result: RunResult = {
        taskId: opts.task.id, repo: opts.task.repo, arm: opts.arm.id, runIndex: opts.runIndex,
        model: opts.model ?? null, refQuestion: opts.task.refQuestion, harnessCommit,
        exitCode: exec.exitCode, timedOut: exec.timedOut, success, endedOnAsk,
        goldRecall: opts.task.kind === "question" ? questionRecall(finalText, opts.task.gold.files) : goldRecall(edited, opts.task.gold.files),
        edited, firstGoldTurn: firstGold, asks,
        modelCalls: totals?.modelCalls ?? 0, toolCalls: totals?.toolCalls ?? countToolCalls(events),
        toolCallsByTool: totals?.toolCallsByTool ?? {}, tokensIn: totals?.tokensIn ?? 0,
        tokensCached: totals?.tokensCached ?? 0, tokensNew: totals?.tokensNew ?? 0, tokensOut: totals?.tokensOut ?? 0,
        costUsd: totals?.costUsd ?? 0, wallTimeMs: totals?.wallTimeMs ?? (Date.now() - wallStart),
        doctorOk: doctor !== null, sharedDirty, notes, startedAt,
      };
      if (recall !== undefined) result.recall = recall;
      const failed = !success;
      if (!(opts.keepFailed === true && failed)) {
        const cleanNotes = await cleanupWorkspace(ws);
        notes.push(...cleanNotes);
      } else {
        console.log(`graph run failed, kept workspace: ${wsDir}`);
      }
      return result;
    }, opts.sourceConfigPath);
  } catch (err) {
    notes.push(`run failed: ${String(err).slice(0, 500)}`);
    if (!(opts.keepFailed === true)) {
      notes.push(...await cleanupWorkspace(ws));
    }
    const r = fail({});
    r.harnessCommit = harnessCommit;
    r.sharedDirty = fingerprintShared(opts.baseDir, opts.shared) !== fpBefore;
    return r;
  }
}

export function ensureStateDir(outDir: string): string {
  const stateDir = join(outDir, "state");
  mkdirSync(stateDir, { recursive: true });
  return stateDir;
}
