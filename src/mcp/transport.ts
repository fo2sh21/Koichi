import type { JSONRPCMessage, Transport, TransportSendOptions } from "@modelcontextprotocol/client";
import type { OutsideItem } from "../outside/item.ts";
import type { OutsideLauncher } from "../outside/launch.ts";
import type { CallLimits, OutsideProcess } from "../outside/process.ts";

export const DEFAULT_MAX_LINE_BYTES = 10 * 1024 * 1024;
export const DEFAULT_MAX_CONSECUTIVE_NON_JSON = 20;
export const DEFAULT_START_LIMIT_MS = 8_000;

export interface LauncherTransportOptions {
  launcher: OutsideLauncher;
  item: OutsideItem;
  sessionId: string;
  projectRoot: string;
  startLimitMs?: number;
  maxLineBytes?: number;
  maxConsecutiveNonJson?: number;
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
  private proc: OutsideProcess | undefined;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  private consecutiveNonJson = 0;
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
      onOutput: (chunk) => this.handleChunk(chunk),
    });
    this.proc = proc;
    void proc.exited.then(() => {
      void this.closeWithReason(proc.endReason ?? "the server exited", undefined, true);
    });
  }

  async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
    if (this.closing || this.isClosed || !this.proc) {
      throw new Error(this.reason ?? "MCP connection is closed");
    }
    this.proc.write(`${JSON.stringify(message)}\n`);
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
    this.pending = [];
    this.pendingBytes = 0;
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
    let offset = 0;
    while (offset < chunk.length) {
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
      if (this.closing || this.isClosed) return;
      offset = nl + 1;
    }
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
