import {
  InsufficientScopeError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type JSONRPCMessage,
  type TransportSendOptions,
} from "@modelcontextprotocol/client";
import { registerLoadedSecret } from "../core/scrub.ts";
import { fillReferences, OutsideItemError, referencedVariables, type OutsideItem } from "../outside/item.ts";
import type { CallLimits } from "../outside/process.ts";
import {
  cappedErrorResponse,
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_MAX_QUEUED_BYTES,
  isTooManyBadEvents,
  MAX_ERROR_BODY_BYTES,
  NotificationLimiter,
  wrapJsonResponse,
  wrapSseResponse,
  type StreamHooks,
} from "./http-streams.ts";
import { McpNeedsLogin, type CheckedFetch, type McpLink, type McpLogin } from "./link.ts";
import { cleanErrorText, isPlainObject } from "./listing.ts";
import { McpServerError } from "./types.ts";

export { DEFAULT_MAX_MESSAGE_BYTES, DEFAULT_MAX_QUEUED_BYTES, MAX_ERROR_BODY_BYTES };

const DELETE_TIMEOUT_MS = 2_000;
const MAX_LIMIT_MS = 2_147_483_647;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const TRANSIENT_PROBE_STATUSES = new Set([408, 429]);

/** An HTTP request failure where the server is certain not to have run the call. */
export class McpNotSentError extends McpServerError {
  constructor(message: string) {
    super(message);
    this.name = "McpNotSentError";
  }
}

export interface HttpLinkOptions {
  item: OutsideItem;
  fetch: CheckedFetch;
  login?: McpLogin;
  env?: Readonly<Record<string, string | undefined>>;
  maxMessageBytes?: number;
  maxQueuedBytes?: number;
  maxErrorChars?: number;
}

interface PendingSend {
  message: JSONRPCMessage;
  isCall: boolean;
  written: boolean;
  isProbe: boolean;
  sawUnfollowedRedirect: boolean;
  notSentError?: Error;
}

interface CallWatcher {
  bytes(count: number): void;
  fail(error: Error): void;
}

export function findNeedsLogin(err: unknown): McpNeedsLogin | undefined {
  let cur: unknown = err;
  for (let i = 0; i < 6 && cur instanceof Error; i++) {
    if (cur instanceof McpNeedsLogin) return cur;
    cur = cur.cause;
  }
  return undefined;
}

export function hasAuthorizationHeader(item: OutsideItem): boolean {
  return Object.keys(item.headers).some((name) => name.toLowerCase() === "authorization");
}

function clampLimit(value: number): number {
  if (Number.isNaN(value)) return 0;
  if (value === Number.POSITIVE_INFINITY) return MAX_LIMIT_MS;
  return Math.max(0, Math.min(Math.floor(value), MAX_LIMIT_MS));
}

function mediaTypeOf(header: string | null): string {
  if (!header) return "";
  const semi = header.indexOf(";");
  return (semi === -1 ? header : header.slice(0, semi)).trim().toLowerCase();
}

function asRec(msg: JSONRPCMessage): Record<string, unknown> | null {
  return isPlainObject(msg) ? (msg as Record<string, unknown>) : null;
}

function isCallRequest(msg: JSONRPCMessage): boolean {
  const rec = asRec(msg);
  return rec !== null && (rec["method"] === "tools/call" || rec["method"] === "resources/read") && rec["id"] !== undefined;
}

function isAnyRequest(msg: JSONRPCMessage): msg is JSONRPCMessage & { id: string | number; method: string } {
  const rec = asRec(msg);
  return rec !== null && typeof rec["method"] === "string" && (typeof rec["id"] === "string" || typeof rec["id"] === "number");
}

function isResponseFor(msg: JSONRPCMessage, id: string | number): boolean {
  const rec = asRec(msg);
  return rec !== null && rec["method"] === undefined && rec["id"] === id && ("result" in rec || "error" in rec);
}

function buildHeaders(
  item: OutsideItem,
  env: Readonly<Record<string, string | undefined>>,
): { headers: Record<string, string>; hasAuthHeader: boolean; secretValues: string[] } {
  const headers: Record<string, string> = {};
  const secretValues: string[] = [];
  let hasAuthHeader = false;
  for (const [name, template] of Object.entries(item.headers)) {
    let value: string;
    try {
      value = fillReferences(template, env);
    } catch (err) {
      throw new McpNotSentError(err instanceof Error ? err.message : String(err));
    }
    headers[name] = value;
    registerLoadedSecret(value);
    if (value.length >= 4) secretValues.push(value);
    const bearer = /^Bearer\s+(.+)$/i.exec(value);
    if (bearer && bearer[1]!.length >= 4) secretValues.push(bearer[1]!);
    for (const ref of referencedVariables(template)) {
      const refVal = Object.hasOwn(env, ref) ? env[ref] : undefined;
      if (refVal) {
        registerLoadedSecret(refVal);
        if (refVal.length >= 4) secretValues.push(refVal);
      }
    }
    if (name.toLowerCase() === "authorization") hasAuthHeader = true;
  }
  return { headers, hasAuthHeader, secretValues };
}

function stripSecretsAndQuery(raw: string, url: URL, secrets: ReadonlySet<string>): string {
  let out = raw;
  if (url.search.length > 1) {
    out = out.split(url.href).join(`${url.origin}${url.pathname}`).split(url.search).join("");
    const noQ = url.search.slice(1);
    if (noQ.length >= 4) out = out.split(noQ).join("");
  }
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join("[REDACTED]");
  }
  return out;
}

function isPreConnectRefusal(err: unknown): boolean {
  if (err instanceof OutsideItemError || err instanceof McpNotSentError) return true;
  if (typeof err !== "object" || err === null) return false;
  const rec = err as Record<string, unknown>;
  if (rec["notSent"] === true || rec["beforeConnect"] === true || rec["sent"] === false) return true;
  if (rec["code"] === "ECONNREFUSED") return true;
  const name = typeof rec["name"] === "string" ? rec["name"] : "";
  if (name === "CheckedFetchError" || name === "SsrfBlockedError") return true;
  const message = typeof rec["message"] === "string" ? rec["message"] : "";
  return /^(?:SSRF blocked|Blocked address|Address blocked|disallowed protocol|URL credentials|invalid URL|DNS lookup)/i.test(message);
}

export class HttpLink implements McpLink {
  readonly hasPerRequestStream = true;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  onMessageWritten?: (message: JSONRPCMessage) => void;

  private readonly inner: StreamableHTTPClientTransport;
  private readonly baseFetch: CheckedFetch;
  private readonly url: URL;
  private readonly serverName: string;
  private readonly hasAuthHeader: boolean;
  private readonly hasLogin: boolean;
  private readonly configuredHeaders: Record<string, string>;
  private readonly login?: McpLogin;
  private readonly secrets = new Set<string>();
  private readonly maxMessageBytes: number;
  private readonly maxQueuedBytes: number;
  private readonly maxErrorChars: number;
  private readonly notifications = new NotificationLimiter();
  private readonly watchers = new Set<CallWatcher>();
  private readonly activeFetches = new Set<AbortController>();
  private readonly activeReaders = new Set<ReadableStreamDefaultReader<Uint8Array>>();
  private readonly pendingResponses = new Map<string | number, { received: boolean; isCall: boolean }>();
  private readonly pendingSends = new Map<string | number, PendingSend>();
  private pendingSend: PendingSend | null = null;
  private observedSessionId: string | undefined;
  private deleteAbort: AbortController | null = null;
  private closing = false;
  private isClosed = false;
  private closeNotified = false;
  private reason: string | null = null;
  private closePromise: Promise<void> | null = null;
  private consecutiveBadEvents = 0;

  constructor(opts: HttpLinkOptions) {
    if (opts.item.run.type !== "http") throw new McpNotSentError(`Server "${opts.item.name}" is not an HTTP server.`);
    this.baseFetch = opts.fetch;
    this.url = new URL(opts.item.run.url);
    this.serverName = opts.item.name;
    this.maxMessageBytes = opts.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES;
    this.maxQueuedBytes = opts.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES;
    this.maxErrorChars = opts.maxErrorChars ?? 2_000;

    const { headers, hasAuthHeader, secretValues } = buildHeaders(opts.item, opts.env ?? process.env);
    this.hasAuthHeader = hasAuthHeader;
    this.configuredHeaders = headers;
    for (const s of secretValues) this.secrets.add(s);

    const login = hasAuthHeader ? undefined : opts.login;
    this.login = login;
    this.hasLogin = login !== undefined;
    const authProvider = login
      ? {
          token: async () => {
            const value = await login.access();
            if (value) {
              registerLoadedSecret(value);
              if (value.length >= 4) this.secrets.add(value);
            }
            return value;
          },
          onUnauthorized: async () => {
            await login.renew();
          },
        }
      : undefined;

    this.inner = new StreamableHTTPClientTransport(this.url, {
      fetch: (input, init) => this.runFetch(input, init),
      redirectPolicy: "same-origin",
      onInsufficientScope: "throw",
      reconnectionOptions: {
        initialReconnectionDelay: 1_000,
        maxReconnectionDelay: 30_000,
        reconnectionDelayGrowFactor: 1.5,
        maxRetries: 0,
      },
      requestInit: { headers },
      ...(authProvider ? { authProvider } : {}),
    });

    this.inner.onmessage = (message) => {
      const rec = asRec(message);
      if (rec) {
        const id = rec["id"];
        if ((typeof id === "string" || typeof id === "number") && isResponseFor(message, id)) {
          const entry = this.pendingResponses.get(id);
          if (entry) {
            entry.received = true;
            this.pendingResponses.delete(id);
            if (entry.isCall) this.notifications.endCall();
          }
        }
      }
      this.onmessage?.(message);
    };
    this.inner.onerror = (error) => {
      if (!this.closing && !this.isClosed) this.onerror?.(this.cleanError(error));
    };
    this.inner.onclose = () => this.finishClose();
  }

  get closed(): boolean {
    return this.isClosed || this.closing;
  }

  get closeReason(): string | null {
    return this.reason;
  }

  ready(): void {}

  async start(): Promise<void> {
    if (this.closing || this.isClosed) throw new McpNotSentError(this.reason ?? "MCP connection is closed");
    await this.inner.start();
  }

  async send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    if (this.closing || this.isClosed) throw new McpNotSentError(this.reason ?? "MCP connection is closed");
    const isCall = isCallRequest(message);
    const isReq = isAnyRequest(message);
    const reqId = isReq ? message.id : undefined;
    const isProbe = asRec(message)?.["method"] === "server/discover";
    const sendState: PendingSend = { message, isCall, written: false, isProbe, sawUnfollowedRedirect: false };
    const prevSend = this.pendingSend;
    this.pendingSend = sendState;
    if (reqId !== undefined) {
      this.pendingResponses.set(reqId, { received: false, isCall });
      this.pendingSends.set(reqId, sendState);
      if (isCall) this.notifications.beginCall();
    }
    const sendOpts: TransportSendOptions = isReq
      ? {
          ...options,
          onRequestStreamEnd: () => {
            options?.onRequestStreamEnd?.();
            if (this.closing || this.isClosed) return;
            const entry = reqId !== undefined ? this.pendingResponses.get(reqId) : undefined;
            if (reqId !== undefined) this.pendingResponses.delete(reqId);
            if (entry && !entry.received) void this.terminate("the server closed the stream before answering");
          },
        }
      : (options ?? {});
    try {
      await this.inner.send(message, sendOpts);
    } catch (err) {
      if (reqId !== undefined) this.pendingResponses.delete(reqId);
      throw this.classifySendError(err, sendState);
    } finally {
      if (reqId !== undefined) this.pendingSends.delete(reqId);
      if (this.pendingSend === sendState) this.pendingSend = prevSend;
    }
  }

  watchCall<T>(answer: Promise<T>, limits: CallLimits): Promise<T> {
    if (this.closing || this.isClosed) {
      return Promise.reject(new Error(this.reason ?? "the server connection is closed"));
    }
    let fail!: (error: Error) => void;
    const failed = new Promise<never>((_, reject) => {
      fail = reject;
    });
    const limitMs = clampLimit(limits.limitMs);
    const stallMs = clampLimit(limits.stallMs);
    const maxOutputBytes = clampLimit(limits.maxOutputBytes);
    const limitTimer = setTimeout(() => void this.terminate(`a call took longer than ${limitMs} ms`), limitMs);
    const newStall = () => setTimeout(() => void this.terminate(`a call was silent for ${stallMs} ms`), stallMs);
    let stallTimer = newStall();
    let bytes = 0;
    const watcher: CallWatcher = {
      bytes: (n) => {
        clearTimeout(stallTimer);
        stallTimer = newStall();
        bytes += n;
        if (bytes > maxOutputBytes) void this.terminate(`a call returned more than ${maxOutputBytes} bytes`);
      },
      fail,
    };
    this.watchers.add(watcher);
    return Promise.race([answer, failed]).finally(() => {
      clearTimeout(limitTimer);
      clearTimeout(stallTimer);
      this.watchers.delete(watcher);
    });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.reason = this.reason ?? "closed";
    this.rejectWatchers(this.reason);
    this.closePromise = (async () => {
      try {
        if (this.inner.sessionId || this.observedSessionId) await this.tryDeleteSession();
      } finally {
        this.abortAll();
        await this.inner.close().catch(() => {});
        this.finishClose();
      }
    })();
    return this.closePromise;
  }

  terminate(why?: string): Promise<void> {
    this.reason = this.reason ?? why ?? "closed";
    this.closing = true;
    this.deleteAbort?.abort();
    this.abortAll();
    this.rejectWatchers(this.reason);
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      try {
        await this.inner.close().catch(() => {});
      } finally {
        this.finishClose();
      }
    })();
    return this.closePromise;
  }

  private finishClose(): void {
    this.isClosed = true;
    this.notifications.endCall();
    this.pendingResponses.clear();
    this.rejectWatchers(this.reason ?? "the server connection closed");
    if (!this.closeNotified) {
      this.closeNotified = true;
      this.onclose?.();
    }
  }

  private rejectWatchers(why: string): void {
    for (const w of this.watchers) w.fail(new Error(why));
  }

  private abortAll(): void {
    for (const ac of this.activeFetches) ac.abort();
    this.activeFetches.clear();
    for (const reader of this.activeReaders) void reader.cancel().catch(() => {});
    this.activeReaders.clear();
  }

  private async tryDeleteSession(): Promise<void> {
    const deleteAc = new AbortController();
    this.deleteAbort = deleteAc;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        deleteAc.abort();
        resolve();
      }, DELETE_TIMEOUT_MS);
    });
    try {
      const work = this.inner.sessionId
        ? this.inner.terminateSession().catch(() => {})
        : this.sendObservedDelete(deleteAc.signal);
      await Promise.race([work, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (this.deleteAbort === deleteAc) this.deleteAbort = null;
    }
  }

  private async sendObservedDelete(signal: AbortSignal): Promise<void> {
    const sid = this.observedSessionId;
    if (!sid) return;
    this.observedSessionId = undefined;
    try {
      const headers = new Headers(this.configuredHeaders);
      headers.set("mcp-session-id", sid);
      if (this.login) {
        const value = await this.login.access();
        if (value) headers.set("Authorization", `Bearer ${value}`);
      }
      await this.baseFetch(this.url, { method: "DELETE", headers, redirect: "manual", signal });
    } catch {}
  }

  private streamHooks(fetchAc: AbortController): StreamHooks {
    return {
      maxMessageBytes: this.maxMessageBytes,
      maxQueuedBytes: this.maxQueuedBytes,
      isClosed: () => this.closing || this.isClosed,
      onBytes: (n) => {
        for (const w of this.watchers) w.bytes(n);
      },
      onFatal: (msg) => void this.terminate(msg),
      cleanError: (err) => this.cleanError(err),
      trackReader: (reader) => {
        this.activeReaders.add(reader);
        return () => {
          this.activeReaders.delete(reader);
          this.activeFetches.delete(fetchAc);
        };
      },
    };
  }

  private findSendState(method: string, init?: RequestInit): PendingSend | null {
    if (method !== "POST") return null;
    if (typeof init?.body === "string") {
      try {
        const parsed = JSON.parse(init.body) as Record<string, unknown>;
        const id = parsed["id"];
        if (typeof id === "string" || typeof id === "number") return this.pendingSends.get(id) ?? this.pendingSend;
      } catch {}
    }
    return this.pendingSend;
  }

  private async runFetch(input: string | URL, init?: RequestInit): Promise<Response> {
    const method = (init?.method ?? "GET").toUpperCase();
    const ac = new AbortController();
    this.activeFetches.add(ac);
    const signals: AbortSignal[] = [ac.signal];
    if (init?.signal) signals.push(init.signal);
    if (method === "DELETE" && this.deleteAbort) signals.push(this.deleteAbort.signal);
    const combined = signals.length === 1 ? ac.signal : AbortSignal.any(signals);

    const sendState = this.findSendState(method, init);
    if (sendState && !sendState.written && sendState.isCall) {
      sendState.written = true;
      this.onMessageWritten?.(sendState.message);
    }

    let response: Response;
    try {
      response = await this.baseFetch(input, { ...init, redirect: "manual", signal: combined });
    } catch (err) {
      this.activeFetches.delete(ac);
      if (sendState && isPreConnectRefusal(err)) {
        const cleaned = new McpNotSentError(this.cleanText(err instanceof Error ? err.message : String(err)));
        sendState.notSentError = cleaned;
        throw cleaned;
      }
      throw this.cleanError(err);
    }

    if (sendState?.isProbe && response.ok) {
      const sid = response.headers.get("mcp-session-id");
      if (sid) this.observedSessionId = sid;
    }

    if (REDIRECT_STATUSES.has(response.status)) {
      this.activeFetches.delete(ac);
      if (sendState && !isSameOriginRedirect(input, response)) {
        sendState.sawUnfollowedRedirect = true;
        if (sendState.isProbe) {
          await response.body?.cancel().catch(() => {});
          throw new McpNotSentError(`Server "${this.serverName}" answered with a redirect that was not followed (HTTP ${response.status}).`);
        }
      }
      return cappedErrorResponse(response, MAX_ERROR_BODY_BYTES);
    }

    if (!response.ok) {
      this.activeFetches.delete(ac);
      if (sendState?.isProbe && TRANSIENT_PROBE_STATUSES.has(response.status)) {
        await response.body?.cancel().catch(() => {});
        throw new McpNotSentError(`Server "${this.serverName}" was not ready (HTTP ${response.status}).`);
      }
      if (method === "POST" && response.status === 404 && (this.inner.sessionId || this.observedSessionId)) {
        void this.terminate("the server session expired (HTTP 404)");
      }
      return cappedErrorResponse(response, MAX_ERROR_BODY_BYTES);
    }

    if (response.status === 202 || !response.body) {
      this.activeFetches.delete(ac);
      return response;
    }
    const media = mediaTypeOf(response.headers.get("content-type"));
    if (media === "application/json") return wrapJsonResponse(response, this.streamHooks(ac));
    if (media === "text/event-stream") {
      return wrapSseResponse(response, this.streamHooks(ac), this.notifications, (bad) => {
        this.consecutiveBadEvents = bad ? this.consecutiveBadEvents + 1 : 0;
        return isTooManyBadEvents(this.consecutiveBadEvents);
      });
    }
    this.activeFetches.delete(ac);
    return cappedErrorResponse(response, MAX_ERROR_BODY_BYTES);
  }

  private authFailedError(afterRenew: boolean): Error {
    if (this.hasAuthHeader) {
      return new McpNotSentError(`Server "${this.serverName}" refused the configured credentials (HTTP 401).`);
    }
    if (!this.hasLogin) return new McpNeedsLogin(this.serverName);
    const msg = afterRenew
      ? `Server "${this.serverName}" still refused the login after renewing it (HTTP 401).`
      : `Server "${this.serverName}" refused the login (HTTP 401).`;
    return new McpNotSentError(msg);
  }

  private classifySendError(err: unknown, sendState: PendingSend): Error {
    if (err instanceof McpNeedsLogin) return err;
    if (sendState.notSentError) return sendState.notSentError;
    if (err instanceof McpNotSentError) return err;
    if (err instanceof InsufficientScopeError) {
      return new McpNotSentError(`Server "${this.serverName}" denied access: the login does not have enough permission (HTTP 403).`);
    }
    if (err instanceof UnauthorizedError) return this.authFailedError(false);
    if (err instanceof SdkHttpError) {
      const status = (err.data as { status?: number } | undefined)?.status;
      if (status === 401) return this.authFailedError(true);
      if (status === 403) return new McpNotSentError(`Server "${this.serverName}" denied access (HTTP 403).`);
      if (sendState.sawUnfollowedRedirect || (typeof status === "number" && REDIRECT_STATUSES.has(status))) {
        return new McpNotSentError(this.cleanText(err.message));
      }
      if (status === 404 && (this.inner.sessionId || this.observedSessionId)) {
        void this.terminate("the server session expired (HTTP 404)");
        return new Error("the server session expired (HTTP 404)");
      }
      return this.cleanError(err);
    }
    if (err instanceof SdkError && err.code === SdkErrorCode.ClientHttpAuthentication) {
      return this.authFailedError(true);
    }
    if (sendState.sawUnfollowedRedirect) {
      return new McpNotSentError(this.cleanText(err instanceof Error ? err.message : String(err)));
    }
    return this.cleanError(err);
  }

  private cleanText(text: string): string {
    return cleanErrorText(stripSecretsAndQuery(text, this.url, this.secrets), this.maxErrorChars);
  }

  private cleanError(err: unknown): Error {
    return new Error(this.cleanText(err instanceof Error ? err.message : String(err)));
  }
}

function isSameOriginRedirect(input: string | URL, response: Response): boolean {
  const target = response.headers.get("location");
  if (!target || (response.status !== 307 && response.status !== 308)) return false;
  try {
    const from = new URL(typeof input === "string" ? input : input.href);
    const to = new URL(target, from);
    return to.origin === from.origin && !(to.username || to.password);
  } catch {
    return false;
  }
}
