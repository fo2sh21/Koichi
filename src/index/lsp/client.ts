import { mkdirSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { OutsideProcess } from "../../outside/process.ts";
import { norm } from "../../tools/contracts.ts";
import { canonicalFloorChecker, safeCanonicalAbs } from "../../tools/path-policy.ts";
import { CancelError, RequestTracker } from "./client-requests.ts";
import type { Diagnostic } from "./diff.ts";
import { encodeFrame, LspFrameError, LspFrameReader, MAX_FRAME_BYTES } from "./framing.ts";
import {
  ALLOWED_LSP_METHODS,
  assertAllowedMethod,
  canonicalRoot,
  cleanLspEnv,
  DiagnosticStore,
  isRecord,
  MAX_DIAGNOSTICS_PER_FILE,
  parseDiagnosticList,
  serverRequestReply,
  uriToAllowedFile,
  type AllowedLspMethod,
  type DiagnosticQueryResult,
} from "./protocol.ts";

export { ALLOWED_LSP_METHODS, MAX_DIAGNOSTICS_PER_FILE, uriToAllowedFile, type AllowedLspMethod, type DiagnosticQueryResult };

const DEFAULT_START_LIMIT_MS = 15_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 500;
const IDLE_OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024;

export interface LspClientOptions {
  readonly file: string;
  readonly args: readonly string[];
  readonly projectRoot: string;
  readonly stateDir: string;
  readonly env?: Record<string, string | undefined>;
  readonly startLimitMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly maxFrameBytes?: number;
  readonly maxDiagnosticsPerFile?: number;
  readonly onExit?: (reason: string) => void;
  readonly onAnswered?: () => void;
  readonly onOutput?: () => void;
  readonly onProgress?: () => void;
  readonly onPush?: (key: string, diagnostics: readonly Diagnostic[], version: number | undefined) => void;
}

interface JsonRpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

export class LspClient {
  readonly exited: Promise<void>;
  private readonly proc: OutsideProcess;
  private readonly reader: LspFrameReader;
  private readonly store = new DiagnosticStore();
  private readonly rootReal: string;
  private readonly floor: (abs: string) => boolean;
  private readonly maxDiagnosticsPerFile: number;
  private readonly shutdownTimeoutMs: number;
  private readonly onAnswered?: () => void;
  private readonly onOutput?: () => void;
  private readonly onProgress?: () => void;
  private readonly onPush?: (key: string, diagnostics: readonly Diagnostic[], version: number | undefined) => void;
  private readonly requests = new RequestTracker();
  private ready = false;
  private modeValue: "pull" | "push" = "push";
  private exitNotified = false;
  private probeInFlight = false;
  private closing: Promise<void> | null = null;

  constructor(opts: LspClientOptions) {
    this.rootReal = canonicalRoot(opts.projectRoot);
    this.floor = canonicalFloorChecker(opts.stateDir, this.rootReal);
    this.maxDiagnosticsPerFile = opts.maxDiagnosticsPerFile ?? MAX_DIAGNOSTICS_PER_FILE;
    this.shutdownTimeoutMs = opts.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
    this.onAnswered = opts.onAnswered;
    this.onOutput = opts.onOutput;
    this.onProgress = opts.onProgress;
    this.onPush = opts.onPush;
    this.reader = new LspFrameReader(opts.maxFrameBytes ?? MAX_FRAME_BYTES);
    const cwd = join(opts.stateDir, "lsp-cwd");
    mkdirSync(cwd, { recursive: true });
    this.proc = new OutsideProcess({
      file: opts.file,
      args: opts.args,
      cwd,
      env: cleanLspEnv(this.rootReal, opts.env ?? process.env),
      startLimitMs: opts.startLimitMs ?? DEFAULT_START_LIMIT_MS,
      idleOutputLimitBytes: IDLE_OUTPUT_LIMIT_BYTES,
      onOutput: (chunk) => this.handleOutput(chunk),
    });
    this.exited = this.proc.exited.then(() => {
      const reason = this.proc.endReason ?? "exited";
      this.requests.failAll(new Error(reason));
      this.store.wake();
      if (!this.exitNotified) {
        this.exitNotified = true;
        opts.onExit?.(reason);
      }
    });
  }

  get mode(): "pull" | "push" {
    return this.modeValue;
  }

  get isReady(): boolean {
    return this.ready && this.proc.endReason === null;
  }

  get endReason(): string | null {
    return this.proc.endReason;
  }

  get pid(): number | undefined {
    return this.proc.pid;
  }

  fileUri(abs: string): string {
    return pathToFileURL(safeCanonicalAbs(resolve(abs))).href;
  }

  versionOf(abs: string): number | undefined {
    return this.store.docs.get(this.keyOf(abs))?.version;
  }

  changeSeqOf(abs: string): number | undefined {
    return this.store.docs.get(this.keyOf(abs))?.changeSeq;
  }

  currentSeq(): number {
    return this.store.currentSeq();
  }

  latestPush(abs: string): Diagnostic[] | undefined {
    return this.store.latestPush(this.keyOf(abs));
  }

  async initialize(): Promise<void> {
    const rootUri = pathToFileURL(this.rootReal).href;
    const result = await this.sendRequest("initialize", {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: basename(this.rootReal) || "root" }],
      capabilities: {
        workspace: {
          configuration: true,
          workspaceFolders: true,
          didChangeWatchedFiles: { dynamicRegistration: false },
        },
        textDocument: {
          synchronization: { didSave: false, willSave: false, willSaveWaitUntil: false },
          diagnostic: { dynamicRegistration: false },
          publishDiagnostics: { versionSupport: true },
        },
      },
    });
    const caps = isRecord(result) && isRecord(result.capabilities) ? result.capabilities : {};
    this.modeValue = caps.diagnosticProvider ? "pull" : "push";
    this.sendNotification("initialized", {});
    this.ready = true;
    this.proc.ready();
  }

  didOpen(abs: string, languageId: string, text: string): "sent" | "not sent" {
    const key = this.keyOf(abs);
    const uri = this.fileUri(abs);
    let frame: Buffer;
    try {
      frame = this.encodeNotification("textDocument/didOpen", {
        textDocument: { uri, languageId, version: 1, text },
      });
    } catch (err) {
      if (err instanceof LspFrameError) return "not sent";
      throw err;
    }
    this.store.open(key, uri);
    this.proc.write(frame.toString("utf8"));
    return "sent";
  }

  didChange(abs: string, text: string): number {
    const key = this.keyOf(abs);
    const prev = this.store.docs.get(key);
    const version = (prev?.version ?? 0) + 1;
    const uri = prev?.uri ?? this.fileUri(abs);
    let frame: Buffer;
    try {
      frame = this.encodeNotification("textDocument/didChange", {
        textDocument: { uri, version },
        contentChanges: [{ text }],
      });
    } catch (err) {
      if (err instanceof LspFrameError) return 0;
      throw err;
    }
    const doc = this.store.change(key, uri);
    this.proc.write(frame.toString("utf8"));
    return doc.version;
  }

  didClose(abs: string): void {
    const key = this.keyOf(abs);
    const uri = this.store.docs.get(key)?.uri ?? this.fileUri(abs);
    this.store.close(key);
    this.sendNotification("textDocument/didClose", { textDocument: { uri } });
  }

  didChangeWatchedFiles(changes: ReadonlyArray<{ abs: string; type: 1 | 2 | 3 }>): void {
    const filtered: Array<{ uri: string; type: 1 | 2 | 3 }> = [];
    for (const change of changes) {
      const uri = this.fileUri(change.abs);
      if (uriToAllowedFile(uri, this.rootReal, this.floor)) filtered.push({ uri, type: change.type });
    }
    if (filtered.length > 0) this.sendNotification("workspace/didChangeWatchedFiles", { changes: filtered });
  }

  diagnosticsFor(
    abs: string,
    opts: {
      timeoutMs: number;
      signal?: AbortSignal;
      expectedVersion?: number;
      afterSeq?: number;
      allowCachedPush?: boolean;
      requireAfterSeq?: boolean;
    },
  ): Promise<DiagnosticQueryResult> {
    if (!this.isReady) return Promise.resolve({ status: "unavailable" });
    if (opts.signal?.aborted) return Promise.resolve({ status: "aborted" });
    if (opts.timeoutMs <= 0) return Promise.resolve({ status: "timeout" });
    if (this.modeValue === "pull") return this.pullDiagnostics(abs, opts.timeoutMs, opts.signal);
    return this.store.waitForPush(this.keyOf(abs), opts, () => this.isReady);
  }

  probeDiagnostic(abs: string): void {
    if (!this.isReady || this.modeValue !== "pull" || this.probeInFlight) return;
    const uri = this.store.docs.get(this.keyOf(abs))?.uri ?? this.fileUri(abs);
    if (!uriToAllowedFile(uri, this.rootReal, this.floor)) return;
    this.probeInFlight = true;
    void this.sendRequest("textDocument/diagnostic", { textDocument: { uri } })
      .then(() => this.onAnswered?.())
      .catch(() => undefined)
      .finally(() => {
        this.probeInFlight = false;
      });
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = this.closeInner();
    return this.closing;
  }

  forceStop(reason: string): Promise<void> {
    this.ready = false;
    return this.proc.stop(reason).then(() => this.exited);
  }

  private async closeInner(): Promise<void> {
    if (this.proc.endReason !== null) return this.exited;
    if (this.ready) {
      this.ready = false;
      try {
        await this.requestWithTimeout("shutdown", null, this.shutdownTimeoutMs);
      } catch {}
      try {
        this.sendNotification("exit", null);
      } catch {}
      await this.proc.stopGracefully("closed");
    } else {
      await this.proc.stop("closed");
    }
    await this.exited;
  }

  private keyOf(abs: string): string {
    return norm(safeCanonicalAbs(resolve(abs)));
  }

  private async pullDiagnostics(abs: string, timeoutMs: number, signal: AbortSignal | undefined): Promise<DiagnosticQueryResult> {
    const uri = this.store.docs.get(this.keyOf(abs))?.uri ?? this.fileUri(abs);
    const allowed = uriToAllowedFile(uri, this.rootReal, this.floor);
    if (!allowed) return { status: "unavailable" };
    let result: unknown;
    try {
      result = await this.requestWithTimeout("textDocument/diagnostic", { textDocument: { uri } }, timeoutMs, signal);
    } catch (err) {
      return err instanceof CancelError ? { status: err.kind } : { status: "unavailable" };
    }
    if (!isRecord(result)) return { status: "unavailable" };
    if (result.kind === "unchanged") {
      const cached = this.store.getPull(allowed.key);
      return cached ? { status: "ok", diagnostics: cached } : { status: "unavailable" };
    }
    if (!Array.isArray(result.items)) return { status: "unavailable" };
    if (result.items.length > this.maxDiagnosticsPerFile) {
      void this.proc.stop(`too many diagnostics (${result.items.length}) for ${allowed.rel}`);
      return { status: "unavailable" };
    }
    const parsed = parseDiagnosticList(result.items, allowed.rel);
    this.store.setPull(allowed.key, parsed);
    return { status: "ok", diagnostics: [...parsed] };
  }

  private sendRaw(payload: Record<string, unknown>): void {
    this.proc.write(encodeFrame({ jsonrpc: "2.0", ...payload }).toString("utf8"));
  }

  private encodeNotification(method: AllowedLspMethod, params: unknown): Buffer {
    assertAllowedMethod(method);
    const msg: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) msg.params = params;
    return encodeFrame(msg);
  }

  private sendNotification(method: AllowedLspMethod, params: unknown): void {
    this.proc.write(this.encodeNotification(method, params).toString("utf8"));
  }

  private sendRequest(method: AllowedLspMethod, params: unknown): Promise<unknown> {
    return this.requests.sendRequest((payload) => this.sendRaw(payload), method, params);
  }

  private requestWithTimeout(method: AllowedLspMethod, params: unknown, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    return this.requests.requestWithTimeout(
      (payload) => this.sendRaw(payload),
      (id) => this.sendNotification("$/cancelRequest", { id }),
      method,
      params,
      timeoutMs,
      signal,
    );
  }

  private handleOutput(chunk: Buffer): void {
    this.onOutput?.();
    let messages: unknown[];
    try {
      messages = this.reader.push(chunk);
    } catch (err) {
      void this.proc.stop(err instanceof Error ? err.message : String(err));
      return;
    }
    for (const raw of messages) {
      this.handleMessage(raw as JsonRpcMessage);
      if (this.proc.endReason !== null) return;
    }
  }

  private handleMessage(msg: JsonRpcMessage): void {
    if (typeof msg.method === "string" && msg.id !== undefined) {
      try {
        this.sendRaw(serverRequestReply(msg.id, msg.method, msg.params));
      } catch {}
      return;
    }
    if (typeof msg.method === "string") {
      if (msg.method === "textDocument/publishDiagnostics") this.handlePublishDiagnostics(msg.params);
      else if (msg.method === "$/progress") this.onProgress?.();
      return;
    }
    if (typeof msg.id === "number") {
      this.requests.handleReply(msg.id, msg.error, msg.result, this.onAnswered);
    }
  }

  private handlePublishDiagnostics(params: unknown): void {
    if (!isRecord(params) || typeof params.uri !== "string" || !Array.isArray(params.diagnostics)) return;
    const allowed = uriToAllowedFile(params.uri, this.rootReal, this.floor);
    if (!allowed) return;
    if (!this.store.docs.has(allowed.key)) return;
    if (params.diagnostics.length > this.maxDiagnosticsPerFile) {
      void this.proc.stop(`too many diagnostics (${params.diagnostics.length})`);
      return;
    }
    const version = typeof params.version === "number" && Number.isInteger(params.version) ? params.version : undefined;
    const parsed = parseDiagnosticList(params.diagnostics, allowed.rel);
    if (!this.store.recordPush(allowed.key, version, parsed)) return;
    this.onAnswered?.();
    this.onPush?.(allowed.key, parsed, version);
  }
}
