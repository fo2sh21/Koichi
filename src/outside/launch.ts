import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { readHookConfig } from "../config/hooks.ts";
import { registerLoadedSecret } from "../core/scrub.ts";
import { ensureStateSubdir } from "../core/state-dir.ts";
import { containedIn, rootRealOf } from "../tools/contracts.ts";
import { childEnv } from "../tools/run_cmd/env.ts";
import type { OutsideApprovals } from "./approvals.ts";
import { envWithoutRoots, inspectItem, type DigestCache, type Inspected } from "./inspect.ts";
import { fillReferences, OutsideItemError, referencedVariables, type OutsideItem } from "./item.ts";
import { OutsideProcess, OutsideProcessError } from "./process.ts";

export const START_LIMIT_MS = 8_000;
export const RUN_LIMIT_MS = 8_000;
export const RUN_OUTPUT_LIMIT_BYTES = 1024 * 1024;
const RUN_REASON_MAX_CHARS = 300;
const RECHECK_MS = 2_000;
const CLOSE_CLEANUP_WAIT_MS = 6_000;

function throughLinks(path: string): string {
  let cur = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(cur), ...rest);
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return join(cur, ...rest);
      rest.unshift(basename(cur));
      cur = parent;
    }
  }
}

export class NotApprovedError extends Error {}

export interface LauncherOptions {
  stateDir: string;
  approvals: OutsideApprovals;
  env?: NodeJS.ProcessEnv;
  recheckMs?: number;
}

export interface StartOptions {
  sessionId: string;
  projectRoot: string;
  startLimitMs?: number;
  /** Normal endings close the program's input and wait for it before killing; run() keeps the immediate stop. */
  gracefulStop?: boolean;
  trackDescendants?: boolean;
  onOutput(chunk: Buffer): void;
}

export interface RunOptions {
  sessionId: string;
  projectRoot: string;
  limitMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  input?: string | Uint8Array;
}

export type RunFailureCause = "exit" | "timeout" | "output" | "cancelled" | "start";

export class OutsideRunError extends OutsideProcessError {
  readonly stdout: string;
  readonly stderrTail: string;
  readonly cause: RunFailureCause;

  constructor(message: string, failure: { stdout: string; stderrTail: string; cause: RunFailureCause }) {
    super(message);
    this.name = "OutsideRunError";
    this.stdout = failure.stdout;
    this.stderrTail = failure.stderrTail;
    this.cause = failure.cause;
  }
}

function runFailureCause(reason: string, proc: OutsideProcess): RunFailureCause {
  if (reason.startsWith("a call took longer than") || reason.startsWith("a call was silent for")) return "timeout";
  if (reason.startsWith("a call returned more than")) return "output";
  if (reason.startsWith("could not start") || reason.startsWith("did not start within")) return "start";
  if (reason === "cancelled" || reason.includes("approval was removed") || reason.includes("shutting down")) return "cancelled";
  if (reason.startsWith("ended with")) return "exit";
  return proc.exitCode !== null ? "exit" : "cancelled";
}

export interface RunResult {
  readonly stdout: string;
  readonly hash: string;
}

function shortRunReason(item: OutsideItem, code: number | null, endReason: string | null, stderrTail: string): string {
  const flat = stderrTail.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
  const tail = flat.length > RUN_REASON_MAX_CHARS ? `${flat.slice(0, RUN_REASON_MAX_CHARS)}…` : flat;
  const status = code !== null ? `exited with code ${code}` : endReason ?? "did not finish cleanly";
  return tail.length > 0 ? `${item.kind} ${item.name} ${status}: ${tail}` : `${item.kind} ${item.name} ${status}`;
}

interface Running {
  item: OutsideItem;
  hash: string;
  codeHash: string;
  projectRoot: string;
  configBacked: boolean;
  sessionId: string;
  process: OutsideProcess;
  graceful: boolean;
}

/** The only way an outside program starts. There is no entry point that takes a bare command. */
export class OutsideLauncher {
  private readonly opts: LauncherOptions;
  private readonly running = new Set<Running>();
  private readonly finishing = new Set<Promise<void>>();
  private readonly stopListening: () => void;
  private readonly codeFileCache = new Map<string, { signature: string; digest: string }>();
  private recheck: ReturnType<typeof setInterval> | null = null;
  private closed = false;

  constructor(opts: LauncherOptions) {
    this.opts = opts;
    this.stopListening = opts.approvals.onRemoved((kind, name) => {
      void this.stopWhere((r) => r.item.kind === kind && r.item.name === name, "its approval was removed", true);
    });
  }

  /** Reads the item from disk again and fails unless a person approved exactly this content. */
  approvedNow(item: OutsideItem, projectRoot: string): Inspected {
    const seen = this.inspectNow(item, projectRoot);
    if (!this.opts.approvals.isApproved(item.kind, item.name, seen.hash)) {
      throw new NotApprovedError(`${item.kind} ${item.name} is off: ${this.opts.approvals.latest(item.kind, item.name) ? "it changed since it was approved" : "nobody has approved it"}`);
    }
    return seen;
  }

  /** Inspects the item as approvedNow does, without looking at the approvals file. */
  inspectNow(item: OutsideItem, projectRoot: string, digestCache?: DigestCache): Inspected {
    const roots = item.projectRoot ? [projectRoot, item.projectRoot] : [projectRoot];
    const env = envWithoutRoots(this.opts.env ?? process.env, roots);
    return inspectItem(item, { projectRoot, env, ...(digestCache ? { digestCache } : {}) });
  }

  /** True while the approval the server started with is still recorded and the definition and code files are unchanged. */
  stillApproved(item: OutsideItem, projectRoot: string, startedHash: string, startedCodeHash: string): boolean {
    try {
      if (!this.opts.approvals.isApproved(item.kind, item.name, startedHash)) return false;
      const roots = item.projectRoot ? [projectRoot, item.projectRoot] : [projectRoot];
      const env = envWithoutRoots(this.opts.env ?? process.env, roots);
      return inspectItem(item, { projectRoot, env, codeFileCache: this.codeFileCache }).codeHash === startedCodeHash;
    } catch {
      return false;
    }
  }

  start(item: OutsideItem, opts: StartOptions): OutsideProcess {
    return this.spawnChecked(item, opts).process;
  }

  /** Runs an approved program once, collects stdout only up to the byte and time limits, and requires exit code 0. */
  async run(item: OutsideItem, opts: RunOptions): Promise<RunResult> {
    if (opts.signal?.aborted) {
      throw new OutsideRunError("cancelled", { stdout: "", stderrTail: "", cause: "cancelled" });
    }
    const limitMs = opts.limitMs ?? RUN_LIMIT_MS;
    const maxOutputBytes = opts.maxOutputBytes ?? RUN_OUTPUT_LIMIT_BYTES;
    const input = opts.input;
    const hasInput = input !== undefined;
    const chunks: Buffer[] = [];
    let bytes = 0;
    let outputExceeded = false;
    let proc: OutsideProcess;
    const started = this.spawnChecked(item, {
      sessionId: opts.sessionId,
      projectRoot: opts.projectRoot,
      startLimitMs: limitMs,
      trackDescendants: hasInput,
      onOutput: (chunk) => {
        if (bytes + chunk.length > maxOutputBytes) {
          if (hasInput) {
            outputExceeded = true;
            void proc.stop(`a call returned more than ${maxOutputBytes} bytes`);
          }
          return;
        }
        bytes += chunk.length;
        chunks.push(chunk);
      },
    });
    proc = started.process;
    const hash = started.hash;
    const codeHash = started.codeHash;
    const stdout = (): string => Buffer.concat(chunks).toString("utf8");
    const fail = (message: string, cause: RunFailureCause): OutsideRunError =>
      new OutsideRunError(message, { stdout: stdout(), stderrTail: proc.stderrTail(), cause });
    const checkStillApproved = (): void => {
      if (item.kind !== "hook") return;
      const why = this.notApprovedReason(item, opts.projectRoot, hash, codeHash, item.definedIn.length > 0 && existsSync(item.definedIn));
      if (why !== null) throw fail(`${item.kind} ${item.name} stopped: ${why}`, "cancelled");
    };
    proc.ready();
    const onAbort = () => {
      void proc.stop("cancelled");
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const writing = hasInput ? proc.writeAndClose(input, limitMs) : null;
    const answered = writing === null ? proc.exited : writing.then(() => proc.exited);
    try {
      await proc.call(answered, { limitMs, stallMs: limitMs, maxOutputBytes });
    } catch (e) {
      if (proc.exitCode === 0 && proc.endReason === "ended with code 0") {
        if (outputExceeded) throw fail(`${item.kind} ${item.name} stopped: a call returned more than ${maxOutputBytes} bytes`, "output");
        checkStillApproved();
        return { stdout: stdout(), hash };
      }
      if (proc.exitCode !== null && proc.exitCode !== 0) {
        throw fail(shortRunReason(item, proc.exitCode, proc.endReason, proc.stderrTail()), "exit");
      }
      const reason = e instanceof Error ? e.message : String(e);
      await proc.stop(reason);
      throw fail(`${item.kind} ${item.name} stopped: ${reason}`, runFailureCause(reason, proc));
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
    }
    if (proc.exitCode !== 0) {
      throw fail(shortRunReason(item, proc.exitCode, proc.endReason, proc.stderrTail()), "exit");
    }
    if (outputExceeded) {
      throw fail(`${item.kind} ${item.name} stopped: a call returned more than ${maxOutputBytes} bytes`, "output");
    }
    checkStillApproved();
    return { stdout: stdout(), hash };
  }

  private spawnChecked(item: OutsideItem, opts: StartOptions): { process: OutsideProcess; hash: string; codeHash: string } {
    if (this.closed) throw new OutsideItemError("Koichi is shutting down");
    // From here to the start nothing may wait: what was checked is what starts.
    const seen = this.approvedNow(item, opts.projectRoot);
    if (!seen.start) throw new OutsideItemError(`${item.kind} ${item.name} has no program to start`);
    const roots = [opts.projectRoot, ...(item.projectRoot ? [item.projectRoot] : [])]
      .map((r) => rootRealOf(r))
      .filter((r): r is string => r !== null);
    const cwd = throughLinks(join(this.opts.stateDir, "outside", `${item.kind}-${item.name}`));
    // Package runners look for settings and packages in the folders above the working folder.
    if (roots.some((root) => containedIn(root, cwd))) throw new OutsideItemError("the state folder is inside the project, so outside programs are off");
    const source = envWithoutRoots(this.opts.env ?? process.env, [opts.projectRoot, ...(item.projectRoot ? [item.projectRoot] : [])]);
    const env = childEnv(opts.projectRoot, source);
    for (const [name, value] of Object.entries(item.env)) {
      const filled = fillReferences(value, source);
      registerLoadedSecret(filled);
      for (const ref of referencedVariables(value)) registerLoadedSecret(source[ref]!);
      if (process.platform === "win32") for (const old of Object.keys(env)) if (old.toLowerCase() === name.toLowerCase()) delete env[old];
      env[name] = filled;
    }
    // Python would otherwise write __pycache__ into a PYTHONPATH folder, changing the approval by itself.
    const envName = (name: string): string => (process.platform === "win32" ? name.toLowerCase() : name);
    const names = new Set(Object.keys(env).map(envName));
    const code = item.settings["code"];
    const checksPython = names.has(envName("PYTHONPATH")) || names.has(envName("PYTHONUSERBASE")) || names.has(envName("VIRTUAL_ENV")) || (Array.isArray(code) && code.length > 0);
    if (checksPython && !names.has(envName("PYTHONDONTWRITEBYTECODE"))) env["PYTHONDONTWRITEBYTECODE"] = "1";
    const workDir = ensureStateSubdir(this.opts.stateDir, "outside", `${item.kind}-${item.name}`);
    const started = new OutsideProcess({
      ...seen.start,
      cwd: workDir,
      env,
      startLimitMs: opts.startLimitMs ?? START_LIMIT_MS,
      trackDescendants: opts.trackDescendants === true,
      onOutput: opts.onOutput,
    });
    const codeHash = seen.codeHash ?? seen.hash;
    const entry: Running = {
      item,
      hash: seen.hash,
      codeHash,
      projectRoot: opts.projectRoot,
      configBacked: item.definedIn.length > 0 && existsSync(item.definedIn),
      sessionId: opts.sessionId,
      process: started,
      graceful: opts.gracefulStop === true,
    };
    this.running.add(entry);
    const settled = started.exited.then(() => started.stop("finished"));
    this.finishing.add(settled);
    void settled.then(() => {
      this.finishing.delete(settled);
    });
    void started.exited.then(() => {
      this.running.delete(entry);
      if (this.running.size === 0) this.stopRecheck();
    });
    this.startRecheck();
    return { process: started, hash: seen.hash, codeHash };
  }

  stopSession(sessionId: string): Promise<void> {
    return this.stopWhere((r) => r.sessionId === sessionId, "its session ended");
  }

  async close(): Promise<void> {
    this.closed = true;
    this.stopListening();
    this.stopRecheck();
    await this.stopWhere(() => true, "Koichi is shutting down");
    await this.waitFinishing();
  }

  private async waitFinishing(): Promise<void> {
    if (this.finishing.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, CLOSE_CLEANUP_WAIT_MS);
    });
    try {
      await Promise.race([Promise.all([...this.finishing]), deadline]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async stopWhere(match: (r: Running) => boolean, why: string, immediate = false): Promise<void> {
    await Promise.all(
      [...this.running]
        .filter(match)
        .map((r) => (!immediate && r.graceful ? r.process.stopGracefully(why) : r.process.stop(why))),
    );
  }

  private currentHookItem(item: OutsideItem, projectRoot: string, configBacked: boolean): OutsideItem | null | undefined {
    if (!configBacked) return undefined;
    try {
      const cfg = readHookConfig({ projectRoot, stateDir: this.opts.stateDir });
      if (!cfg) return null;
      return cfg.hooks.find((h) => h.item.name === item.name && h.item.layer === item.layer)?.item ?? null;
    } catch {
      return null;
    }
  }

  private notApprovedReason(
    item: OutsideItem,
    projectRoot: string,
    hash: string,
    codeHash: string,
    configBacked: boolean,
  ): string | null {
    try {
      if (item.kind !== "hook") {
        return this.opts.approvals.isApproved(item.kind, item.name, hash) ? null : "its approval was removed";
      }
      const current = this.currentHookItem(item, projectRoot, configBacked);
      if (current === null) return "it changed since it was approved";
      const checkItem = current === undefined ? item : current;
      if (this.stillApproved(checkItem, projectRoot, hash, codeHash)) return null;
      return this.opts.approvals.isApproved(item.kind, item.name, hash)
        ? "it changed since it was approved"
        : "its approval was removed";
    } catch {
      return "its approval was removed";
    }
  }

  /** Another Koichi process can remove an approval, and this one only sees that in the file. */
  private startRecheck(): void {
    if (this.recheck) return;
    this.recheck = setInterval(() => {
      for (const r of [...this.running]) {
        const why = this.notApprovedReason(r.item, r.projectRoot, r.hash, r.codeHash, r.configBacked);
        if (why !== null) void r.process.stop(why);
      }
    }, this.opts.recheckMs ?? RECHECK_MS);
    this.recheck.unref?.();
  }

  private stopRecheck(): void {
    if (this.recheck) clearInterval(this.recheck);
    this.recheck = null;
  }
}
