import { spawn, type ChildProcess } from "node:child_process";
import { InterruptedError } from "../../graph/engine/log-retry.ts";
import { scrubSecrets } from "../../core/event-log.ts";
import { redactBoundarySecrets, secretBoundaryLookahead } from "../../core/scrub.ts";
import { stripTerminalEscapes } from "../../core/scrub-probe.ts";
import type { ToolContext } from "../contracts.ts";
import { resolveInAllowedRoots } from "../contracts.ts";
import { classifyCommand } from "./classify.ts";
import { childEnv, scratchChildEnv } from "./env.ts";
import { hardenGitStageSpecs } from "./git-harden.ts";
import { killProcessTree } from "./kill.ts";
import { parseCommand, type ChainOp } from "./parse.ts";
import { resolveExecutable } from "./resolve-exe.ts";
import { resolveNodeBin } from "./node-bin.ts";
import { vercelEnv } from "./vercel.ts";
import { DEFAULT_STALL_SECONDS, DEFAULT_TIMEOUT_SECONDS, stallNote, timeoutNote, withNote } from "./limits.ts";

export interface RunCmdResult {
  exitCode: number | null;
  output: string;
  truncated: boolean;
  stalled?: true;
  timedOut?: true;
  durationMs: number;
}

export interface StageSpec {
  file: string;
  args: string[];
  env?: Record<string, string>;
}

export interface ChainOpts {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  stallMs: number;
  signal?: AbortSignal;
}

export const RAW_OUTPUT_CAP = 1 << 20;
export const RAW_OUTPUT_LOOKAHEAD = 4096;
const STALL_CHECK_MS = 100;

interface Sink {
  totalBytes: number;
  keptBytes: number;
  chunks: Buffer[];
  lastOutputAt: number;
}

function appendChunk(sink: Sink, chunk: Buffer): void {
  sink.totalBytes += chunk.length;
  sink.lastOutputAt = performance.now();
  const limit = RAW_OUTPUT_CAP + secretBoundaryLookahead();
  if (sink.keptBytes >= limit) return;
  const room = limit - sink.keptBytes;
  sink.chunks.push(room >= chunk.length ? chunk : chunk.subarray(0, room));
  sink.keptBytes += Math.min(room, chunk.length);
}

export function collapseCarriageReturns(text: string): string {
  return text
    .replace(/\r+\n/g, "\n")
    .split("\n")
    .map((line) => line.slice(line.lastIndexOf("\r") + 1))
    .join("\n");
}

export function renderCapturedText(raw: string): string {
  return scrubSecrets(stripTerminalEscapes(collapseCarriageReturns(raw))) as string;
}

export function renderCapturedBounded(buf: Buffer, cap: number = RAW_OUTPUT_CAP): string {
  if (buf.length <= cap) return renderCapturedText(buf.toString("utf8"));
  let boundary = cap;
  while (boundary > 0 && (buf[boundary]! & 0xc0) === 0x80) boundary--;
  const splitChar = boundary < cap;
  const text = buf.toString("utf8");
  const cutChars = buf.subarray(0, boundary).toString("utf8").length;
  const prefix = redactBoundarySecrets(text, cutChars);
  const raw = splitChar && prefix === text.slice(0, cutChars) ? prefix + "�" : prefix;
  return renderCapturedText(raw);
}

function finishOutput(sink: Sink): { output: string; truncated: boolean } {
  return { output: renderCapturedBounded(Buffer.concat(sink.chunks)), truncated: sink.totalBytes > RAW_OUTPUT_CAP };
}

function stageDone(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", (code) => resolve(code));
  });
}

async function runPipeline(group: StageSpec[], opts: ChainOpts, sink: Sink, live: Set<ChildProcess>): Promise<number | null> {
  const children = group.map((spec) => {
    const child = spawn(spec.file, spec.args, {
      cwd: opts.cwd,
      env: spec.env ?? opts.env,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
    live.add(child);
    child.on("error", () => undefined);
    return child;
  });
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
    child.stderr?.on("data", (chunk: Buffer) => appendChunk(sink, chunk));
    if (i === children.length - 1) {
      child.stdout?.on("data", (chunk: Buffer) => appendChunk(sink, chunk));
    } else {
      const next = children[i + 1]!.stdin;
      child.stdout?.on("data", (chunk: Buffer) => {
        sink.lastOutputAt = performance.now();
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
  for (const c of children) live.delete(c);
  for (const e of spawnErrors) {
    if (e !== null && e !== undefined) throw e instanceof Error ? e : new Error(String(e));
  }
  return codes[codes.length - 1] ?? null;
}

function splitGroups(specs: StageSpec[], ops: ChainOp[]): { groups: StageSpec[][]; connectors: ChainOp[] } {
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

export async function executeChain(specs: StageSpec[], ops: ChainOp[], opts: ChainOpts): Promise<RunCmdResult> {
  const startedAt = performance.now();
  const sink: Sink = { totalBytes: 0, keptBytes: 0, chunks: [], lastOutputAt: startedAt };
  const live = new Set<ChildProcess>();
  let timedOut = false;
  let stalled = false;
  const killLive = async (): Promise<void> => {
    const pids = [...live].map((c) => c.pid).filter((p): p is number => p !== undefined);
    await killProcessTree(pids);
    for (const c of live) {
      try {
        c.stdout?.destroy();
      } catch {
        continue;
      }
      try {
        c.stderr?.destroy();
      } catch {
        continue;
      }
      try {
        c.stdin?.destroy();
      } catch {
        continue;
      }
    }
  };
  const timeout = setTimeout(() => {
    timedOut = true;
    void killLive();
  }, opts.timeoutMs);
  const onSignalAbort = (): void => {
    void killLive();
  };
  if (opts.signal) {
    if (opts.signal.aborted) {
      clearTimeout(timeout);
      throw new InterruptedError("run_cmd interrupted before spawn");
    }
    opts.signal.addEventListener("abort", onSignalAbort, { once: true });
  }
  const stall = setInterval(() => {
    if (performance.now() - sink.lastOutputAt >= opts.stallMs) {
      stalled = true;
      void killLive();
    }
  }, STALL_CHECK_MS);
  const abortedNow = (): boolean => opts.signal?.aborted === true;
  const { groups, connectors } = splitGroups(specs, ops);
  let exitCode: number | null = 0;
  try {
    for (let gi = 0; gi < groups.length; gi++) {
      if (timedOut || stalled || abortedNow()) break;
      if (gi > 0) {
        const connector = connectors[gi - 1]!;
        if (connector === "&&" && exitCode !== 0) continue;
        if (connector === "||" && exitCode === 0) continue;
      }
      const code = await runPipeline(groups[gi]!, opts, sink, live);
      exitCode = code;
      if (timedOut || stalled || abortedNow()) break;
    }
  } finally {
    clearTimeout(timeout);
    clearInterval(stall);
    opts.signal?.removeEventListener("abort", onSignalAbort);
  }
  if (abortedNow() && !timedOut && !stalled) {
    await killLive();
    throw new InterruptedError("run_cmd interrupted");
  }
  if (timedOut || stalled) {
    await killLive();
  }
  const finished = finishOutput(sink);
  const durationMs = Math.round(performance.now() - startedAt);
  if (stalled) {
    return {
      exitCode: null,
      output: withNote(finished.output, stallNote(Math.round(opts.stallMs / 1000))),
      truncated: finished.truncated,
      stalled: true,
      durationMs,
    };
  }
  if (timedOut) {
    const output = withNote(finished.output, timeoutNote(Math.round(opts.timeoutMs / 1000)));
    return { exitCode: null, output, truncated: finished.truncated, timedOut: true, durationMs };
  }
  return { exitCode, output: finished.output, truncated: finished.truncated, durationMs };
}

function resolveStage(argv: string[], projectRoot: string): StageSpec {
  const res = resolveExecutable(argv[0]!, { projectRoot, env: process.env });
  if (res.kind === "refused") throw new Error(res.reason);
  if (res.kind === "node-shim") {
    const nodeBin = resolveNodeBin(projectRoot, process.env);
    if (!nodeBin.ok) throw new Error(nodeBin.reason);
    return { file: nodeBin.file, args: [res.script, ...argv.slice(1)] };
  }
  return { file: res.path, args: argv.slice(1) };
}

export async function runRunCmd(args: unknown, ctx: ToolContext): Promise<RunCmdResult> {
  const rec = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
  const command = rec.command;
  if (typeof command !== "string" || command.length === 0) throw new Error("command must be a non-empty string");
  const parsed = parseCommand(command);
  if (!parsed.ok) throw new Error(`cannot run an unparseable command: ${parsed.reason}`);
  const cwdInput = typeof rec.cwd === "string" && rec.cwd.length > 0 ? rec.cwd : undefined;
  const classification = classifyCommand(command, {
    projectRoot: ctx.projectRoot,
    cwd: cwdInput,
    ...(ctx.scratchDir ? { extraRoots: [ctx.scratchDir] } : {}),
    ...(ctx.harnessRoot ? { harnessRoot: ctx.harnessRoot } : {}),
  });
  if ((classification.effectClass === "opaque" || classification.effectClass === "self_config") && !ctx.approvedBy) {
    throw new Error(`effect class '${classification.effectClass}' requires approval`);
  }
  let cwd = ctx.projectRoot;
  if (cwdInput !== undefined) {
    const r = resolveInAllowedRoots(ctx.projectRoot, ctx.allowedRoots ?? [], cwdInput);
    if (r.status === "escape" || r.status === "unreadable") throw new Error(`cwd escapes allowed roots: ${cwdInput}`);
    cwd = r.status === "ok" ? r.abs : r.candidateAbs;
  }
  const timeoutSeconds = typeof rec.timeoutSeconds === "number" ? rec.timeoutSeconds : DEFAULT_TIMEOUT_SECONDS;
  const stallSeconds = typeof rec.stallSeconds === "number" ? rec.stallSeconds : DEFAULT_STALL_SECONDS;
  const rawArgv = parsed.chain.stages.map((stage) => stage.argv);
  const baseEnv = { ...childEnv(ctx.projectRoot), ...scratchChildEnv(ctx), ...vercelEnv(rawArgv, ctx) };
  const specs = await hardenGitStageSpecs(
    rawArgv.map((argv) => resolveStage(argv, ctx.projectRoot)),
    rawArgv,
    { projectRoot: ctx.projectRoot, cwd, baseEnv, stateDir: ctx.stateDir },
  );
  return executeChain(specs, parsed.chain.ops, {
    cwd,
    env: baseEnv,
    timeoutMs: timeoutSeconds * 1000,
    stallMs: stallSeconds * 1000,
    signal: ctx.signal,
  });
}

export function foldRunCmd(result: unknown, maxChars: number): unknown {
  if (typeof result !== "object" || result === null) return result;
  const rec = result as Record<string, unknown>;
  if (typeof rec.output !== "string") return result;
  const out = rec.output;
  if (out.length <= maxChars) return result;
  const markerFor = (n: number): string => `... [${n} chars omitted] ...`;
  let head = Math.ceil(maxChars / 2);
  let tail = maxChars - head;
  for (let i = 0; i < 4; i++) {
    const marker = markerFor(out.length - head - tail);
    const room = maxChars - marker.length;
    if (room <= 0) return { ...rec, output: out.slice(0, maxChars) };
    head = Math.ceil(room / 2);
    tail = room - head;
  }
  const marker = markerFor(out.length - head - tail);
  return { ...rec, output: out.slice(0, head) + marker + out.slice(out.length - tail) };
}

/** Cutting by position hides error lines in the middle, so output with lines is left whole for spill, which keeps them. */
export function foldCommandOutput(result: unknown, maxChars: number): unknown {
  const output = typeof result === "object" && result !== null ? (result as Record<string, unknown>).output : undefined;
  return typeof output === "string" && output.includes("\n") ? result : foldRunCmd(result, maxChars);
}
