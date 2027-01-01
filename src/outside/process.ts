import { spawn, type ChildProcess } from "node:child_process";
import { scrubStringWithFlag, secretBoundaryLookahead } from "../core/scrub.ts";
import { killProcessTree } from "../tools/run_cmd/kill.ts";
import { jobFor, type WindowsJob } from "./windows-job.ts";
import { snapshotDescendants, stopOrphansOf, type DescendantSnapshot } from "./windows-orphans.ts";

const STDERR_KEEP = 16_384;
const OUTPUT_GRACE_MS = 500;
const STOP_WAIT_MS = 5_000;
const GRACEFUL_STOP_WAIT_MS = 2_000;
const IDLE_LIMIT_BYTES = 8 * 1024 * 1024;
const IDLE_LIMIT_WINDOW_MS = 60_000;
const MAX_LIMIT = 2_147_483_647;

function idleLimitReason(limitBytes: number): string {
  const shown = limitBytes % (1024 * 1024) === 0 ? `${limitBytes / (1024 * 1024)} MB` : `${limitBytes} bytes`;
  return `wrote more than ${shown} of output in a minute outside a call`;
}

function clampLimit(value: number): number {
  if (Number.isNaN(value)) return 0;
  if (value === Number.POSITIVE_INFINITY) return MAX_LIMIT;
  return Math.max(0, Math.min(Math.floor(value), MAX_LIMIT));
}

interface OutputWatcher {
  stdout(bytes: number): void;
  stderr(bytes: number): void;
}

export interface ProcessSpec {
  file: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  /** Must call `ready()` within this time, or the program is stopped. */
  startLimitMs: number;
  /** Records all descendants before a stop so ones left mid-chain can be stopped too. */
  trackDescendants?: boolean;
  /** Output allowed in a minute outside a call before the process is stopped. */
  idleOutputLimitBytes?: number;
  onOutput(chunk: Buffer): void;
}

export interface CallLimits {
  limitMs: number;
  /** Longest time without a byte of output while the call is open. */
  stallMs: number;
  maxOutputBytes: number;
}

export class OutsideProcessError extends Error {}

/** One running outside program. Any broken limit stops its whole process tree. */
export class OutsideProcess {
  readonly exited: Promise<void>;
  private readonly child: ChildProcess;
  private readonly job: WindowsJob | null;
  private readonly startTimer: ReturnType<typeof setTimeout>;
  private readonly waiting = new Set<(error: OutsideProcessError) => void>();
  private readonly watchers = new Set<OutputWatcher>();
  private readonly idleWindow: Array<{ at: number; bytes: number }> = [];
  private idleBytes = 0;
  private stderr = Buffer.alloc(0);
  private ended: string | null = null;
  private stopping: Promise<void> | null = null;
  private forcedStop = false;
  private exitHold: Promise<void> | null = null;
  private snapshot: DescendantSnapshot | null = null;
  private earlyKill: Promise<void> | null = null;
  private wakeGrace: (() => void) | null = null;
  private cleanup: Promise<void> | null = null;
  private readonly startedAt: number;
  private readonly trackDescendants: boolean;
  private readonly idleLimitBytes: number;
  private readonly idleLimitReason: string;
  private code: number | null = null;
  private exitSeen = false;

  constructor(spec: ProcessSpec) {
    this.startedAt = Date.now();
    this.trackDescendants = spec.trackDescendants === true;
    this.idleLimitBytes =
      spec.idleOutputLimitBytes === undefined ? IDLE_LIMIT_BYTES : clampLimit(spec.idleOutputLimitBytes);
    this.idleLimitReason = idleLimitReason(this.idleLimitBytes);
    this.child = spawn(spec.file, [...spec.args], {
      cwd: spec.cwd,
      env: spec.env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.job = process.platform === "win32" && this.child.pid !== undefined ? jobFor(this.child.pid) : null;
    this.exited = new Promise((done) => {
      const end = (why: string): void => {
        this.job?.terminate();
        clearTimeout(this.startTimer);
        this.fail(why);
        done();
      };
      this.child.once("error", (e) => end(`could not start: ${e.message}`));
      this.child.once("exit", (code, signal) => {
        this.exitSeen = true;
        this.code = code;
        // Its own children may outlive it; on POSIX they still share its process group.
        if (this.child.pid) {
          if (process.platform === "win32") {
            if (this.job !== null) {
              if (!this.job.terminate()) this.cleanup = stopOrphansOf(this.child.pid, this.startedAt, Date.now());
            } else if (this.snapshot === null) this.cleanup = stopOrphansOf(this.child.pid, this.startedAt, Date.now());
          } else {
            void killProcessTree([this.child.pid]);
          }
        }
        let grace: ReturnType<typeof setTimeout> | undefined;
        const finish = (): void => {
          if (grace !== undefined) clearTimeout(grace);
          this.child.off("close", onClose);
          end(`ended with ${signal ?? `code ${code}`}`);
        };
        const onClose = (): void => finish();
        // Its last output can arrive after "exit", but a left-over child can hold the pipe open forever.
        grace = setTimeout(finish, OUTPUT_GRACE_MS);
        this.child.once("close", onClose);
      });
    });
    this.child.stdin!.on("error", () => {});
    this.child.stdout!.on("data", (chunk: Buffer) => {
      if (this.ended !== null) return;
      if (this.watchers.size > 0) {
        for (const watcher of this.watchers) watcher.stdout(chunk.length);
      } else if (this.overIdleLimit(chunk.length)) {
        void this.stop(this.idleLimitReason);
        return;
      }
      if (this.ended === null) spec.onOutput(chunk);
    });
    this.child.stderr!.on("data", (chunk: Buffer) => {
      const keep = STDERR_KEEP + secretBoundaryLookahead();
      const combined = Buffer.concat([this.stderr, chunk]);
      this.stderr = Buffer.from(combined.length > keep ? combined.subarray(combined.length - keep) : combined);
      if (this.ended !== null) return;
      if (this.watchers.size > 0) {
        for (const watcher of this.watchers) watcher.stderr(chunk.length);
      } else if (this.overIdleLimit(chunk.length)) {
        void this.stop(this.idleLimitReason);
      }
    });
    const startLimitMs = clampLimit(spec.startLimitMs);
    this.startTimer = setTimeout(() => void this.stop(`did not start within ${startLimitMs} ms`), startLimitMs);
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** Why the program is no longer usable, or null while it is. */
  get endReason(): string | null {
    return this.ended;
  }

  get exitCode(): number | null {
    return this.code;
  }

  stderrTail(): string {
    const raw = this.stderr;
    let cut = Math.max(0, raw.length - STDERR_KEEP);
    while (cut < raw.length && (raw[cut]! & 0xc0) === 0x80) cut++;
    const full = raw.toString("utf8");
    const cutChars = raw.subarray(0, cut).toString("utf8").length;
    const whole = scrubStringWithFlag(full).out;
    if (cutChars === 0) return whole;
    const prefix = scrubStringWithFlag(full.slice(0, cutChars)).out;
    if (whole.startsWith(prefix)) return whole.slice(prefix.length);
    let i = 0;
    const n = Math.min(prefix.length, whole.length);
    while (i < n && prefix.charCodeAt(i) === whole.charCodeAt(i)) i++;
    const marker = "[REDACTED:VALUE]";
    if (whole.startsWith(marker, i)) return marker + whole.slice(i + marker.length);
    return whole.slice(i);
  }

  ready(): void {
    clearTimeout(this.startTimer);
  }

  write(data: string): void {
    if (this.ended !== null) throw new OutsideProcessError(this.ended);
    this.child.stdin!.write(data);
  }

  /** Writes `data` to the program's input, waits for back-pressure to clear, then closes the input. */
  writeAndClose(data: string | Uint8Array, limitMs?: number): Promise<void> {
    const stdin = this.child.stdin;
    if (!stdin || this.ended !== null) return Promise.resolve();
    return new Promise<void>((resolveDone) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (done) return;
        done = true;
        if (timer !== undefined) clearTimeout(timer);
        stdin.off("drain", onDrain);
        stdin.off("error", finish);
        stdin.off("close", finish);
        resolveDone();
      };
      const close = (): void => {
        try {
          stdin.end();
        } catch {}
        finish();
      };
      const onDrain = (): void => close();
      stdin.on("drain", onDrain);
      stdin.on("error", finish);
      stdin.on("close", finish);
      void this.exited.then(finish);
      if (limitMs !== undefined) {
        const limit = clampLimit(limitMs);
        timer = setTimeout(() => {
          void this.stop(`a call took longer than ${limit} ms`);
          finish();
        }, limit);
      }
      try {
        if (stdin.write(data)) close();
      } catch {
        finish();
      }
    });
  }

  /** Waits for `answer` within the limits, and fails at once when the program ends or is stopped. */
  async call<T>(answer: Promise<T>, limits: CallLimits): Promise<T> {
    if (this.ended !== null) throw new OutsideProcessError(this.ended);
    let fail!: (error: OutsideProcessError) => void;
    const failed = new Promise<never>((_, reject) => (fail = reject));
    const limitMs = clampLimit(limits.limitMs);
    const stallMs = clampLimit(limits.stallMs);
    const maxOutputBytes = clampLimit(limits.maxOutputBytes);
    const limit = setTimeout(() => void this.stop(`a call took longer than ${limitMs} ms`), limitMs);
    const newStall = () => setTimeout(() => void this.stop(`a call was silent for ${stallMs} ms`), stallMs);
    let stall = newStall();
    let bytes = 0;
    let errBytes = 0;
    const watcher: OutputWatcher = {
      stdout: (n) => {
        clearTimeout(stall);
        stall = newStall();
        bytes += n;
        if (bytes > maxOutputBytes) void this.stop(`a call returned more than ${maxOutputBytes} bytes`);
      },
      stderr: (n) => {
        errBytes += n;
        if (errBytes > maxOutputBytes) void this.stop(`a call returned more than ${maxOutputBytes} bytes`);
      },
    };
    this.waiting.add(fail);
    this.watchers.add(watcher);
    try {
      return await Promise.race([answer, failed]);
    } finally {
      clearTimeout(limit);
      clearTimeout(stall);
      this.waiting.delete(fail);
      this.watchers.delete(watcher);
    }
  }

  private overIdleLimit(bytes: number): boolean {
    const now = Date.now();
    this.idleWindow.push({ at: now, bytes });
    this.idleBytes += bytes;
    while (this.idleWindow.length > 0 && now - this.idleWindow[0]!.at > IDLE_LIMIT_WINDOW_MS) {
      this.idleBytes -= this.idleWindow.shift()!.bytes;
    }
    return this.idleBytes > this.idleLimitBytes;
  }

  stop(why: string): Promise<void> {
    return this.beginStop(why, true);
  }

  /** Closes the program's input, waits up to two seconds for it to exit, then stops its whole tree. */
  stopGracefully(why: string): Promise<void> {
    return this.beginStop(why, false);
  }

  /** An exit by itself does not reject calls waiting for an answer until `until` resolves. */
  holdExitFailure(until: Promise<void>): void {
    this.exitHold = until;
  }

  private beginStop(why: string, immediate: boolean): Promise<void> {
    if (this.stopping) {
      if (immediate && !this.forcedStop) {
        this.forcedStop = true;
        this.wakeGrace?.();
      }
      return this.stopping;
    }
    this.forcedStop = immediate;
    clearTimeout(this.startTimer);
    const running = this.ended === null && !this.exitSeen && this.child.pid !== undefined;
    if (running && this.child.pid !== undefined) {
      if (this.trackDescendants && this.job === null) this.snapshot = snapshotDescendants(this.child.pid, this.startedAt);
      if (immediate) this.earlyKill = this.job === null || !this.job.terminate() ? killProcessTree([this.child.pid]) : Promise.resolve();
    }
    this.fail(why);
    this.exitHold = null;
    this.rejectWaiting(why);
    this.stopping = this.finishStop(running);
    return this.stopping;
  }

  private async finishStop(wasRunning: boolean): Promise<void> {
    const pid = this.child.pid;
    const snapshot = this.snapshot;
    if (!this.forcedStop && snapshot) await this.waitAtMost(snapshot.ready.then(() => {}), STOP_WAIT_MS);
    if (!this.forcedStop) {
      if (wasRunning) {
        try {
          this.child.stdin?.end();
        } catch {}
        await this.waitForExitGrace();
        const endedByJob = this.job !== null && this.job.terminate();
        if (!endedByJob && !this.exitSeen && pid !== undefined) await killProcessTree([pid]);
      }
    } else if (wasRunning && pid !== undefined) {
      if (this.earlyKill) await this.earlyKill;
      else if (!this.exitSeen) await killProcessTree([pid]);
    }
    await this.waitAtMost(this.exited, STOP_WAIT_MS);
    await Promise.all([this.waitCleanup(), snapshot ? this.stopSnapshotDescendants(snapshot) : Promise.resolve()]);
  }

  private async stopSnapshotDescendants(snapshot: DescendantSnapshot): Promise<void> {
    try {
      await this.waitAtMost(snapshot.stop(), STOP_WAIT_MS);
    } finally {
      snapshot.dispose();
    }
  }

  private waitForExitGrace(): Promise<void> {
    return new Promise<void>((resolveWait) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.wakeGrace === finish) this.wakeGrace = null;
        resolveWait();
      };
      const timer = setTimeout(finish, GRACEFUL_STOP_WAIT_MS);
      this.wakeGrace = finish;
      void this.exited.then(finish);
    });
  }

  private waitCleanup(): Promise<void> {
    const cleanup = this.cleanup;
    return cleanup === null ? Promise.resolve() : this.waitAtMost(cleanup, STOP_WAIT_MS);
  }

  private waitAtMost(work: Promise<void>, limitMs: number): Promise<void> {
    return new Promise<void>((resolveWait) => {
      const timer = setTimeout(resolveWait, limitMs);
      timer.unref();
      work.then(
        () => {
          clearTimeout(timer);
          resolveWait();
        },
        () => {
          clearTimeout(timer);
          resolveWait();
        },
      );
    });
  }

  private fail(why: string): void {
    if (this.ended !== null) return;
    this.ended = why;
    const hold = this.exitHold;
    if (hold === null) {
      this.rejectWaiting(why);
      return;
    }
    this.exitHold = null;
    void hold.then(() => this.rejectWaiting(why));
  }

  private rejectWaiting(why: string): void {
    for (const reject of this.waiting) reject(new OutsideProcessError(why));
  }
}
