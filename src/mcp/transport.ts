import type { JSONRPCMessage, Transport, TransportSendOptions } from "@modelcontextprotocol/client";
import type { OutsideItem } from "../outside/item.ts";
import type { OutsideLauncher } from "../outside/launch.ts";
import type { CallLimits, OutsideProcess } from "../outside/process.ts";

export const DEFAULT_MAX_LINE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_CONSECUTIVE_NON_JSON = 20;
export const DEFAULT_START_LIMIT_MS = 8_000;
const DEFAULT_MAX_QUEUED_BYTES = 32 * 1024 * 1024;
const NOTIFICATIONS_PASSED_PER_SECOND = 200;
const MAX_NOTIFICATIONS_PER_SECOND = 10_000;
const MAX_NOTIFICATIONS_PER_CALL = 100_000;
const MAX_LINES_PER_TURN = 25;

export interface LauncherTransportOptions {
  launcher: OutsideLauncher;
  item: OutsideItem;
  sessionId: string;
  projectRoot: string;
  startLimitMs?: number;
  maxLineBytes?: number;
  maxConsecutiveNonJson?: number;
  maxQueuedBytes?: number;
}

function isJsonRpcMessage(value: unknown): value is JSONRPCMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>)["jsonrpc"] === "2.0"
  );
}

/**
 * MCP Transport over OutsideLauncher.
 * Exposes `pid` and `stderr` (without `_dispose`) so @modelcontextprotocol/client
 * classifies it as an in-place stdio transport (probe timeout falls back to legacy).
 */
export class LauncherTransport implements Transport {
  readonly stderr = null;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  onMessageWritten?: (message: JSONRPCMessage) => void;

  private readonly opts: LauncherTransportOptions;
  private readonly maxLineBytes: number;
  private readonly maxConsecutiveNonJson: number;
  private readonly maxQueuedBytes: number;
  private proc: OutsideProcess | undefined;
  private queue: Buffer[] = [];
  private queuedBytes = 0;
  private pumping = false;
  private pumpWaiters: Array<() => void> = [];
  private releaseExit: (() => void) | null = null;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private consecutiveNonJson = 0;
  private notificationWindowStart = Date.now();
  private notificationsInWindow = 0;
  private progressPassedInWindow = false;
  private activeRequestId: string | number | null = null;
  private notificationsInRequest = 0;
  private started = false;
  private closing = false;
  private isClosed = false;
  private closeNotified = false;
  private reason: string | null = null;
  private closePromise: Promise<void> | null = null;

  constructor(opts: LauncherTransportOptions) {
    this.opts = opts;
    this.maxLineBytes = opts.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.maxConsecutiveNonJson = opts.maxConsecutiveNonJson ?? DEFAULT_MAX_CONSECUTIVE_NON_JSON;
    this.maxQueuedBytes = opts.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES;
  }

  get pid(): number | null {
    return this.proc?.pid ?? null;
  }

  get closed(): boolean {
    return this.isClosed || this.closing;
  }

  get closeReason(): string | null {
    return this.reason;
  }

  ready(): void {
    this.proc?.ready();
  }

  watchCall<T>(answer: Promise<T>, limits: CallLimits): Promise<T> {
    if (!this.proc) return answer;
    return this.proc.call(answer, limits);
  }

  async start(): Promise<void> {
    if (this.started) throw new Error("MCP transport was already started");
    if (this.closing || this.isClosed) throw new Error(this.reason ?? "MCP connection is closed");
    this.started = true;
    const proc = this.opts.launcher.start(this.opts.item, {
      sessionId: this.opts.sessionId,
      projectRoot: this.opts.projectRoot,
      startLimitMs: this.opts.startLimitMs ?? DEFAULT_START_LIMIT_MS,
      gracefulStop: true,
      trackDescendants: true,
      onOutput: (chunk) => this.handleChunk(chunk),
    });
    this.proc = proc;
    const exitDrained = new Promise<void>((resolve) => {
      this.releaseExit = resolve;
    });
    proc.holdExitFailure(exitDrained);
    void proc.exited.then(() => {
      const why = proc.endReason ?? "the server exited";
      if (this.closing || this.isClosed) {
        this.releaseExitHold();
        return;
      }
      void this.whenDrained().then(() => {
        setImmediate(() => {
          this.releaseExitHold();
          if (this.closing || this.isClosed) return;
          void this.closeWithReason(why, undefined, true);
        });
      });
    });
  }

  private releaseExitHold(): void {
    const release = this.releaseExit;
    this.releaseExit = null;
    release?.();
  }

  private whenDrained(): Promise<void> {
    if (!this.pumping && this.queue.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => this.pumpWaiters.push(resolve));
  }

  private wakePumpWaiters(): void {
    for (const resolve of this.pumpWaiters.splice(0)) resolve();
  }

  async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
    if (this.closing || this.isClosed || !this.proc) {
      throw new Error(this.reason ?? "MCP connection is closed");
    }
    this.proc.write(`${JSON.stringify(message)}\n`);
    const rec = message as unknown as Record<string, unknown>;
    if (typeof rec["method"] === "string" && rec["id"] !== undefined) {
      this.activeRequestId = rec["id"] as string | number;
      this.notificationsInRequest = 0;
    }
    this.onMessageWritten?.(message);
  }

  close(): Promise<void> {
    return this.closeWithReason(this.reason ?? "closed");
  }

  terminate(why?: string): Promise<void> {
    return this.closeWithReason(why ?? this.reason ?? "closed", undefined, true);
  }

  private closeWithReason(why: string, error?: Error, immediate = false): Promise<void> {
    if (this.closePromise) {
      if (immediate && this.proc) {
        const stop = this.proc.stop(this.reason ?? why);
        if (!this.isClosed) void stop.catch(() => {});
      }
      return this.closePromise;
    }
    this.closing = true;
    this.reason = this.reason ?? why;
    this.queue = [];
    this.queuedBytes = 0;
    this.pending = [];
    this.pendingBytes = 0;
    this.releaseExitHold();
    this.wakePumpWaiters();
    const proc = this.proc;
    this.closePromise = (async () => {
      try {
        if (proc) await (immediate ? proc.stop(this.reason ?? why) : proc.stopGracefully(this.reason ?? why));
      } finally {
        this.isClosed = true;
        if (error) this.onerror?.(error);
        if (!this.closeNotified) {
          this.closeNotified = true;
          this.onclose?.();
        }
      }
    })();
    return this.closePromise;
  }

  private handleChunk(chunk: Buffer): void {
    if (this.closing || this.isClosed) return;
    if (this.queuedBytes + chunk.length > this.maxQueuedBytes) {
      const msg = `the server sent too much output at once (more than ${this.maxQueuedBytes} bytes)`;
      void this.closeWithReason(msg, new Error(msg), true);
      return;
    }
    this.queue.push(chunk);
    this.queuedBytes += chunk.length;
    if (!this.pumping) void this.pump();
  }

  private async pump(): Promise<void> {
    this.pumping = true;
    try {
      while (!this.closing && !this.isClosed && this.queue.length > 0) {
        const chunk = this.queue.shift()!;
        this.queuedBytes -= chunk.length;
        let offset = 0;
        let lines = 0;
        while (offset < chunk.length && !this.closing && !this.isClosed) {
          if (lines >= MAX_LINES_PER_TURN) {
            const rest = chunk.subarray(offset);
            this.queue.unshift(rest);
            this.queuedBytes += rest.length;
            break;
          }
          const nl = chunk.indexOf(0x0a, offset);
          if (nl === -1) {
            const rest = chunk.subarray(offset);
            if (this.pendingBytes + rest.length > this.maxLineBytes) {
              const msg = `the server sent a line larger than ${this.maxLineBytes} bytes`;
              void this.closeWithReason(msg, new Error(msg), true);
              return;
            }
            if (rest.length > 0) {
              this.pending.push(Buffer.from(rest));
              this.pendingBytes += rest.length;
            }
            break;
          }
          const part = chunk.subarray(offset, nl);
          if (this.pendingBytes + part.length > this.maxLineBytes) {
            const msg = `the server sent a line larger than ${this.maxLineBytes} bytes`;
            void this.closeWithReason(msg, new Error(msg), true);
            return;
          }
          let lineBuf: Buffer;
          if (this.pending.length === 0) {
            lineBuf = part;
          } else {
            this.pending.push(part);
            lineBuf = Buffer.concat(this.pending, this.pendingBytes + part.length);
            this.pending = [];
            this.pendingBytes = 0;
          }
          if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d) {
            lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
          }
          this.handleLine(lineBuf);
          lines++;
          offset = nl + 1;
        }
        if (!this.closing && !this.isClosed && this.queue.length > 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    } finally {
      this.pumping = false;
      if (!this.closing && !this.isClosed && this.queue.length > 0) void this.pump();
      else if (this.closing || this.isClosed || this.queue.length === 0) this.wakePumpWaiters();
    }
  }

  private countNotification(method: string): "pass" | "drop" | string {
    const now = Date.now();
    if (now - this.notificationWindowStart >= 1000) {
      this.notificationWindowStart = now;
      this.notificationsInWindow = 0;
      this.progressPassedInWindow = false;
    }
    this.notificationsInWindow++;
    if (this.notificationsInWindow > MAX_NOTIFICATIONS_PER_SECOND) {
      return `the server sent more than ${MAX_NOTIFICATIONS_PER_SECOND} notifications in one second`;
    }
    if (this.activeRequestId !== null) {
      this.notificationsInRequest++;
      if (this.notificationsInRequest > MAX_NOTIFICATIONS_PER_CALL) {
        return `the server sent more than ${MAX_NOTIFICATIONS_PER_CALL} notifications for one call`;
      }
    }
    if (method === "notifications/progress" || method === "notifications/message") {
      if (this.notificationsInWindow > NOTIFICATIONS_PASSED_PER_SECOND) {
        if (method !== "notifications/progress" || this.progressPassedInWindow) return "drop";
        this.progressPassedInWindow = true;
        return "pass";
      }
      if (method === "notifications/progress") this.progressPassedInWindow = true;
    }
    return "pass";
  }

  private handleLine(lineBuf: Buffer): void {
    const text = lineBuf.toString("utf8");
    if (text.trim().length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.recordNonJson();
      return;
    }
    if (!isJsonRpcMessage(parsed)) {
      this.recordNonJson();
      return;
    }
    this.consecutiveNonJson = 0;
    const rec = parsed as unknown as Record<string, unknown>;
    if (typeof rec["method"] === "string" && rec["id"] === undefined) {
      const verdict = this.countNotification(rec["method"]);
      if (verdict === "drop") return;
      if (verdict !== "pass") {
        void this.closeWithReason(verdict, new Error(verdict), true);
        return;
      }
    } else if (rec["method"] === undefined && rec["id"] !== undefined && rec["id"] === this.activeRequestId) {
      this.activeRequestId = null;
      this.notificationsInRequest = 0;
    }
    this.onmessage?.(parsed);
  }

  private recordNonJson(): void {
    this.consecutiveNonJson += 1;
    if (this.consecutiveNonJson >= this.maxConsecutiveNonJson) {
      const msg = `the server sent ${this.maxConsecutiveNonJson} unreadable lines in a row`;
      void this.closeWithReason(msg, new Error(msg), true);
    }
  }
}
