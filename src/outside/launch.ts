import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { registerLoadedSecret } from "../core/scrub.ts";
import { ensureStateSubdir } from "../core/state-dir.ts";
import { containedIn, rootRealOf } from "../tools/contracts.ts";
import { childEnv } from "../tools/run_cmd/env.ts";
import type { OutsideApprovals } from "./approvals.ts";
import { envWithoutRoots, inspectItem, type Inspected } from "./inspect.ts";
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
  inspectNow(item: OutsideItem, projectRoot: string): Inspected {
    const roots = item.projectRoot ? [projectRoot, item.projectRoot] : [projectRoot];
    const env = envWithoutRoots(this.opts.env ?? process.env, roots);
    return inspectItem(item, { projectRoot, env });
  }

  /** True while the newest approval is still the one the server started with and the definition and code files are unchanged. */
  stillApproved(item: OutsideItem, projectRoot: string, startedHash: string, startedCodeHash: string): boolean {
    try {
      const latest = this.opts.approvals.latest(item.kind, item.name);
      if (!latest || latest.hash !== startedHash) return false;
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
    if (opts.signal?.aborted) throw new OutsideProcessError("cancelled");
    const limitMs = opts.limitMs ?? RUN_LIMIT_MS;
    const maxOutputBytes = opts.maxOutputBytes ?? RUN_OUTPUT_LIMIT_BYTES;
    const chunks: Buffer[] = [];
    let bytes = 0;
    const { process: proc, hash } = this.spawnChecked(item, {
      sessionId: opts.sessionId,
      projectRoot: opts.projectRoot,
      startLimitMs: limitMs,
      onOutput: (chunk) => {
        if (bytes + chunk.length > maxOutputBytes) return;
        bytes += chunk.length;
        chunks.push(chunk);
      },
    });
    proc.ready();
    const onAbort = () => {
      void proc.stop("cancelled");
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await proc.call(proc.exited, { limitMs, stallMs: limitMs, maxOutputBytes });
    } catch (e) {
      if (proc.exitCode === 0 && proc.endReason === "ended with code 0") {
        return { stdout: Buffer.concat(chunks).toString("utf8"), hash };
      }
      if (proc.exitCode !== null && proc.exitCode !== 0) {
        throw new OutsideProcessError(shortRunReason(item, proc.exitCode, proc.endReason, proc.stderrTail()));
      }
      const reason = e instanceof Error ? e.message : String(e);
      await proc.stop(reason);
      throw new OutsideProcessError(`${item.kind} ${item.name} stopped: ${reason}`);
    } finally {
      opts.signal?.removeEventListener("abort", onAbort);
    }
    if (proc.exitCode !== 0) {
      throw new OutsideProcessError(shortRunReason(item, proc.exitCode, proc.endReason, proc.stderrTail()));
    }
    return { stdout: Buffer.concat(chunks).toString("utf8"), hash };
  }

  private spawnChecked(item: OutsideItem, opts: StartOptions): { process: OutsideProcess; hash: string } {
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
    const source = this.opts.env ?? process.env;
    const env = childEnv(opts.projectRoot, envWithoutRoots(source, [opts.projectRoot, ...(item.projectRoot ? [item.projectRoot] : [])]));
    for (const [name, value] of Object.entries(item.env)) {
      const filled = fillReferences(value, source);
      registerLoadedSecret(filled);
      for (const ref of referencedVariables(value)) registerLoadedSecret(source[ref]!);
      if (process.platform === "win32") for (const old of Object.keys(env)) if (old.toLowerCase() === name.toLowerCase()) delete env[old];
      env[name] = filled;
    }
    const workDir = ensureStateSubdir(this.opts.stateDir, "outside", `${item.kind}-${item.name}`);
    const started = new OutsideProcess({
      ...seen.start,
      cwd: workDir,
      env,
      startLimitMs: opts.startLimitMs ?? START_LIMIT_MS,
      trackDescendants: opts.trackDescendants === true,
      onOutput: opts.onOutput,
    });
    const entry: Running = { item, hash: seen.hash, sessionId: opts.sessionId, process: started, graceful: opts.gracefulStop === true };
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
    return { process: started, hash: seen.hash };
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

  /** Another Koichi process can remove an approval, and this one only sees that in the file. */
  private startRecheck(): void {
    if (this.recheck) return;
    this.recheck = setInterval(() => {
      void this.stopWhere((r) => {
        try {
          const latest = this.opts.approvals.latest(r.item.kind, r.item.name);
          return !latest || latest.hash !== r.hash;
        } catch {
          return true;
        }
      }, "its approval was removed", true);
    }, this.opts.recheckMs ?? RECHECK_MS);
    this.recheck.unref?.();
  }

  private stopRecheck(): void {
    if (this.recheck) clearInterval(this.recheck);
    this.recheck = null;
  }
}
