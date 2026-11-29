import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { isPidAlive } from "../../core/state-dir.ts";
import type { ToolContext } from "../contracts.ts";
import { resolveInAllowedRoots } from "../contracts.ts";
import {
  listDetachedProcesses,
  removeDetachedRecord,
  saveDetachedRecords,
  type BgRecord,
} from "./bg-store.ts";
import { classifyCommand } from "./classify.ts";
import { childEnv, scratchChildEnv } from "./env.ts";
import { vercelEnv } from "./vercel.ts";
import { renderCapturedText, type ChainOpts, type StageSpec } from "./exec.ts";
import { hardenGitStageSpecs } from "./git-harden.ts";
import { killProcessTree } from "./kill.ts";
import { parseCommand, type ChainOp } from "./parse.ts";
import { checkPolicyWatchAtExit } from "./policy-tamper.ts";
import { resolveExecutable } from "./resolve-exe.ts";
import { resolveNodeBin } from "./node-bin.ts";

export { BG_PROCESSES_FILE } from "./bg-store.ts";
export type { BgRecord } from "./bg-store.ts";
export { listDetachedProcesses, processImageMatches, removeDetachedRecord } from "./bg-store.ts";

export const BG_RING_CAP = 256 * 1024;
export const BG_DEFAULT_TAIL = 50;

export interface BgStartResult {
  handle: string;
  pid: number;
  background: "run" | "detached";
  command: string;
}

export interface BgReadResult {
  handle: string;
  pid: number;
  background: "run" | "detached";
  alive: boolean;
  exitCode: number | null;
  output: string;
  truncated: boolean;
}

export interface BgStopResult {
  handle: string;
  pid: number;
  background: "run" | "detached";
  command: string;
  stopped: true;
  reason: string;
}

export interface BgStoppedInfo {
  handle: string;
  pid: number;
  background: "run" | "detached";
  command: string;
}

interface BgLive extends BgRecord {
  pids: number[];
  children: Set<ChildProcess>;
  groups: StageSpec[][];
  connectors: ChainOp[];
  opts: ChainOpts;
  chunks: Buffer[];
  keptBytes: number;
  totalBytes: number;
  done: boolean;
  exitCode: number | null;
  error: string | null;
}

const liveByHandle = new Map<string, BgLive>();

function newHandle(): string {
  for (;;) {
    const handle = `bg-${randomBytes(9).toString("hex")}`;
    if (!liveByHandle.has(handle)) return handle;
  }
}

function ringAppend(entry: BgLive, chunk: Buffer): void {
  entry.totalBytes += chunk.length;
  entry.chunks.push(chunk);
  entry.keptBytes += chunk.length;
  while (entry.keptBytes > BG_RING_CAP) {
    const first = entry.chunks[0]!;
    const excess = entry.keptBytes - BG_RING_CAP;
    if (entry.chunks.length > 1 && first.length <= excess) {
      entry.chunks.shift();
      entry.keptBytes -= first.length;
    } else {
      entry.chunks[0] = first.subarray(excess);
      entry.keptBytes -= excess;
    }
  }
}

function stageDone(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code));
  });
}

function spawnBgGroup(entry: BgLive, group: StageSpec[]): ChildProcess[] {
  return group.map((spec) => {
    const child = spawn(spec.file, spec.args, {
      cwd: entry.cwd,
      env: spec.env ?? entry.opts.env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32" || entry.background === "detached",
    });
    entry.children.add(child);
    if (child.pid !== undefined) entry.pids.push(child.pid);
    child.on("error", () => undefined);
    return child;
  });
}

function resolveBgStage(argv: string[], projectRoot: string): StageSpec {
  const res = resolveExecutable(argv[0]!, { projectRoot, env: process.env });
  if (res.kind === "refused") throw new Error(res.reason);
  if (res.kind === "node-shim") {
    const nodeBin = resolveNodeBin(projectRoot, process.env);
    if (!nodeBin.ok) throw new Error(nodeBin.reason);
    return { file: nodeBin.file, args: [res.script, ...argv.slice(1)] };
  }
  return { file: res.path, args: argv.slice(1) };
}

function splitBgGroups(specs: StageSpec[], ops: ChainOp[]): { groups: StageSpec[][]; connectors: ChainOp[] } {
  const groups: StageSpec[][] = [[specs[0]!]];
  const connectors: ChainOp[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i] === "|") {
      groups[groups.length - 1]!.push(specs[i + 1]!);
    } else {
      connectors.push(ops[i]!);
      groups.push([specs[i + 1]!]);
    }
  }
  return { groups, connectors };
}

export async function startBackground(args: unknown, ctx: ToolContext): Promise<BgStartResult> {
  const rec = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
  const command = rec.command;
  if (typeof command !== "string" || command.length === 0) throw new Error("command must be a non-empty string");
  const runId = ctx.runId;
  if (typeof runId !== "string" || runId.length === 0) throw new Error("run_cmd background requires a run id");
  const background = rec.background === "detached" ? "detached" : "run";
  if (background === "detached" && ctx.stateDir === undefined) {
    throw new Error("stateDir is required for detached background processes");
  }
  const parsed = parseCommand(command);
  if (!parsed.ok) throw new Error(`cannot run an unparseable command: ${parsed.reason}`);
  const cwdInput = typeof rec.cwd === "string" && rec.cwd.length > 0 ? rec.cwd : undefined;
  const classification = classifyCommand(command, { projectRoot: ctx.projectRoot, cwd: cwdInput, ...(ctx.scratchDir ? { extraRoots: [ctx.scratchDir] } : {}) });
  if (classification.effectClass === "opaque" && !ctx.approvedBy) {
    throw new Error("effect class 'opaque' requires approval");
  }
  let cwd = ctx.projectRoot;
  if (cwdInput !== undefined) {
    const r = resolveInAllowedRoots(ctx.projectRoot, ctx.allowedRoots ?? [], cwdInput);
    if (r.status === "escape" || r.status === "unreadable") throw new Error(`cwd escapes allowed roots: ${cwdInput}`);
    cwd = r.status === "ok" ? r.abs : r.candidateAbs;
  }
  const rawArgv = parsed.chain.stages.map((s) => s.argv);
  const baseEnv = { ...childEnv(ctx.projectRoot), ...scratchChildEnv(ctx), ...vercelEnv(rawArgv, ctx) };
  const specs = await hardenGitStageSpecs(rawArgv.map((a) => resolveBgStage(a, ctx.projectRoot)), rawArgv, { projectRoot: ctx.projectRoot, cwd, baseEnv, stateDir: ctx.stateDir });
  const { groups, connectors } = splitBgGroups(specs, parsed.chain.ops);
  const entry: BgLive = {
    handle: newHandle(),
    pid: 0,
    runId,
    background,
    command,
    cwd,
    startedAtMs: Date.now(),
    image: basename(specs[0]!.file),
    pids: [],
    children: new Set(),
    groups,
    connectors,
    opts: { cwd, env: baseEnv, timeoutMs: 0, stallMs: 0 },
    chunks: [],
    keptBytes: 0,
    totalBytes: 0,
    done: false,
    exitCode: null,
    error: null,
  };
  const first = spawnBgGroup(entry, groups[0]!);
  const lead = first[0]?.pid;
  if (lead === undefined) {
    for (const c of first) {
      try {
        c.kill();
      } catch {
        continue;
      }
    }
    throw new Error("background spawn failed: no pid for the lead process");
  }
  entry.pid = lead;
  liveByHandle.set(entry.handle, entry);
  void driveBackground(entry, first).then(
    () => {
      checkPolicyWatchAtExit(entry.handle);
    },
    (err: unknown) => {
      entry.error = err instanceof Error ? err.message : String(err);
      entry.done = true;
      checkPolicyWatchAtExit(entry.handle);
    },
  );
  if (background === "detached") {
    const records = listDetachedProcesses(ctx.stateDir);
    records.push(toBgRecord(entry));
    saveDetachedRecords(ctx.stateDir, records);
  }
  return { handle: entry.handle, pid: entry.pid, background, command };
}

async function driveBackground(entry: BgLive, firstChildren: ChildProcess[]): Promise<void> {
  let exitCode = await wireBgChildren(entry, firstChildren);
  for (let gi = 1; gi < entry.groups.length; gi++) {
    const connector = entry.connectors[gi - 1]!;
    if (connector === "&&" && exitCode !== 0) continue;
    if (connector === "||" && exitCode === 0) continue;
    exitCode = await runBgGroup(entry, entry.groups[gi]!);
  }
  entry.exitCode = exitCode;
  entry.done = true;
}

async function runBgGroup(entry: BgLive, group: StageSpec[]): Promise<number | null> {
  return wireBgChildren(entry, spawnBgGroup(entry, group));
}

async function wireBgChildren(entry: BgLive, children: ChildProcess[]): Promise<number | null> {
  const done = children.map(stageDone);
  const spawnErrors: unknown[] = children.map(() => null);
  children.forEach((child, i) => {
    child.once("error", (e) => {
      spawnErrors[i] = e;
    });
  });
  for (const c of children) {
    c.stdin?.on("error", () => undefined);
    c.stdout?.on("error", () => undefined);
    c.stderr?.on("error", () => undefined);
  }
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    child.stderr?.on("data", (chunk: Buffer) => ringAppend(entry, chunk));
    if (i === children.length - 1) {
      child.stdout?.on("data", (chunk: Buffer) => ringAppend(entry, chunk));
    } else {
      const next = children[i + 1]!.stdin;
      child.stdout?.on("data", (chunk: Buffer) => {
        try {
          if (next && !next.destroyed) {
            if (!next.write(chunk)) {
              child.stdout?.pause();
              next.once("drain", () => child.stdout?.resume());
            }
          }
        } catch {
          return;
        }
      });
      child.stdout?.on("end", () => {
        try {
          next?.end();
        } catch {
          return;
        }
      });
    }
  }
  children[0]!.stdin?.end();
  const codes = await Promise.all(done);
  for (const c of children) entry.children.delete(c);
  for (const e of spawnErrors) {
    if (e !== null && e !== undefined) throw e instanceof Error ? e : new Error(String(e));
  }
  return codes[codes.length - 1] ?? null;
}

function toBgRecord(entry: BgLive): BgRecord {
  return {
    handle: entry.handle,
    pid: entry.pid,
    runId: entry.runId,
    background: entry.background,
    command: entry.command,
    cwd: entry.cwd,
    startedAtMs: entry.startedAtMs,
    image: entry.image,
  };
}

export function listLiveBackgroundRecords(): BgRecord[] {
  return [...liveByHandle.values()].map(toBgRecord);
}

function lookupBgHandle(handle: string, ctx: ToolContext): BgLive {
  const entry = liveByHandle.get(handle);
  if (!entry || (entry.background === "run" && entry.runId !== ctx.runId)) {
    throw new Error(`unknown background handle: ${handle}`);
  }
  return entry;
}

export function backgroundHandleDone(handle: string): boolean | null {
  const entry = liveByHandle.get(handle);
  return entry ? entry.done : null;
}

export function readBackground(args: unknown, ctx: ToolContext): BgReadResult {
  const rec = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
  const handle = rec.readHandle;
  if (typeof handle !== "string" || handle.length === 0) throw new Error("readHandle must be a non-empty string");
  const entry = lookupBgHandle(handle, ctx);
  const output = renderCapturedText(Buffer.concat(entry.chunks).toString("utf8"));
  const tail = typeof rec.tail === "number" ? rec.tail : BG_DEFAULT_TAIL;
  const lines = output.split("\n");
  const sliced =
    lines.length > tail
      ? `... [truncated: showing last ${tail} of ${lines.length} lines] ...\n${lines.slice(-tail).join("\n")}`
      : output;
  return {
    handle: entry.handle,
    pid: entry.pid,
    background: entry.background,
    alive: !entry.done,
    exitCode: entry.exitCode,
    output: sliced,
    truncated: entry.totalBytes > BG_RING_CAP,
  };
}

export async function stopBackground(handle: string, reason: string, ctx: ToolContext): Promise<BgStopResult> {
  const entry = lookupBgHandle(handle, ctx);
  if (entry.background === "detached" && ctx.stateDir === undefined) {
    throw new Error("stateDir is required to stop a detached background process");
  }
  await killProcessTree(entry.pids);
  for (const child of entry.children) {
    try {
      child.stdout?.destroy();
    } catch {
      continue;
    }
    try {
      child.stderr?.destroy();
    } catch {
      continue;
    }
    try {
      child.stdin?.destroy();
    } catch {
      continue;
    }
  }
  entry.done = true;
  checkPolicyWatchAtExit(entry.handle);
  liveByHandle.delete(handle);
  if (entry.background === "detached") {
    removeDetachedRecord(ctx.stateDir, handle);
  }
  return { handle: entry.handle, pid: entry.pid, background: entry.background, command: entry.command, stopped: true, reason };
}

export async function killRunBackgroundProcesses(runId: string): Promise<BgStoppedInfo[]> {
  const stopped: BgStoppedInfo[] = [];
  for (const entry of [...liveByHandle.values()]) {
    if (entry.background !== "run" || entry.runId !== runId) continue;
    try {
      await killProcessTree(entry.pids);
    } catch {
      continue;
    }
    for (const child of entry.children) {
      try {
        child.stdout?.destroy();
      } catch {
        continue;
      }
      try {
        child.stderr?.destroy();
      } catch {
        continue;
      }
      try {
        child.stdin?.destroy();
      } catch {
        continue;
      }
    }
    entry.done = true;
    checkPolicyWatchAtExit(entry.handle);
    liveByHandle.delete(entry.handle);
    stopped.push({ handle: entry.handle, pid: entry.pid, background: entry.background, command: entry.command });
  }
  return stopped;
}
