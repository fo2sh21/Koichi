import { StreamableHTTPClientTransport, type JSONRPCMessage, type TransportSendOptions } from "@modelcontextprotocol/client";
import type { OutsideItem } from "../outside/item.ts";
import type { CallLimits } from "../outside/process.ts";
import {
  asRec,
  buildHeaders,
  classifyHttpSendError,
  cleanHttpText,
  findNeedsLogin,
  findSendStateForBody,
  hasAuthorizationHeader,
  isAnyRequest,
  isCallRequest,
  isPreConnectRefusal,
  isResponseFor,
  isSameOriginRedirect,
  makeAuthProvider,
  McpNotSentError,
  mediaTypeOf,
  REDIRECT_STATUSES,
  TRANSIENT_PROBE_STATUSES,
  watchLinkCall,
  type CallWatcher,
  type PendingSend,
} from "./http-helpers.ts";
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
import { type CheckedFetch, type McpLink, type McpLogin } from "./link.ts";
import type { McpServerEntry } from "./types.ts";
import { readResponseBytes } from "../net/response-body.ts";

export {
  DEFAULT_MAX_MESSAGE_BYTES,
  DEFAULT_MAX_QUEUED_BYTES,
  findNeedsLogin,
  hasAuthorizationHeader,
  MAX_ERROR_BODY_BYTES,
  McpNotSentError,
};

const DELETE_TIMEOUT_MS = 2_000;
const ERROR_BODY_TIMEOUT_MS = 250;

function redirectHost(input: string | URL, response: Response, fallback: URL): string {
  const location = response.headers.get("location");
  if (!location) return fallback.hostname;
  try {
    const from = new URL(typeof input === "string" ? input : input.href);
    return new URL(location, from).hostname;
  } catch {
    return fallback.hostname;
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

export function createHttpLink(opts: {
  item: OutsideItem;
  fetchFor?: (item: OutsideItem) => CheckedFetch;
  loginFor?: (entry: McpServerEntry) => McpLogin | undefined;
  entry?: McpServerEntry;
  env?: Readonly<Record<string, string | undefined>>;
  maxMessageBytes?: number;
  maxErrorChars: number;
}): HttpLink {
  if (!opts.fetchFor) {
    throw new McpNotSentError(`Server "${opts.item.name}" cannot connect over HTTPS because no safe fetcher is configured.`);
  }
  const fetch = opts.fetchFor(opts.item);
  const login = hasAuthorizationHeader(opts.item) ? undefined : opts.loginFor?.(opts.entry ?? { item: opts.item });
  return new HttpLink({
    item: opts.item,
    fetch,
    ...(login ? { login } : {}),
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.maxMessageBytes !== undefined ? { maxMessageBytes: opts.maxMessageBytes } : {}),
    maxErrorChars: opts.maxErrorChars,
  });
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
  private readonly pendingResponses = new Map<string | number, PendingSend>();
  private readonly pendingSends = new Map<string | number, PendingSend>();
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
    const authProvider = login ? makeAuthProvider(login, this.secrets, (t) => this.cleanText(t)) : undefined;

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
      const id = rec?.["id"];
      if ((typeof id === "string" || typeof id === "number") && isResponseFor(message, id)) {
        const entry = this.pendingResponses.get(id);
        if (entry) {
          this.pendingResponses.delete(id);
          this.finishCallTracking(entry);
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
    const sendState: PendingSend = { message, isCall, written: false, isProbe, sawUnfollowedRedirect: false, callEnded: false };
    if (reqId !== undefined) {
      this.pendingResponses.set(reqId, sendState);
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
            if (entry) {
              this.finishCallTracking(entry);
              void this.terminate("the server closed the stream before answering");
            }
          },
        }
      : (options ?? {});
    try {
      await this.inner.send(message, sendOpts);
      if (reqId !== undefined && sendState.responseKind === "json" && this.pendingResponses.has(reqId)) {
        this.pendingResponses.delete(reqId);
        this.finishCallTracking(sendState);
        const msg = "the server returned JSON without an answer for the request";
        void this.terminate(msg);
        throw new Error(msg);
      }
    } catch (err) {
      if (reqId !== undefined) this.pendingResponses.delete(reqId);
      this.finishCallTracking(sendState);
      throw classifyHttpSendError(err, sendState, {
        serverName: this.serverName,
        hasAuthHeader: this.hasAuthHeader,
        hasLogin: this.hasLogin,
        hasSession: Boolean(this.inner.sessionId || this.observedSessionId),
        onSessionExpired: () => void this.terminate("the server session expired (HTTP 404)"),
        cleanText: (text) => this.cleanText(text),
        cleanError: (e) => this.cleanError(e),
      });
    } finally {
      if (reqId !== undefined) this.pendingSends.delete(reqId);
    }
  }

  watchCall<T>(answer: Promise<T>, limits: CallLimits): Promise<T> {
    if (this.closing || this.isClosed) {
      return Promise.reject(new Error(this.reason ?? "the server connection is closed"));
    }
    return watchLinkCall(answer, limits, this.watchers, (why) => void this.terminate(why));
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

  private finishCallTracking(entry: PendingSend): void {
    if (!entry.isCall || entry.callEnded) return;
    entry.callEnded = true;
    this.notifications.endCall();
  }

  private finishClose(): void {
    this.isClosed = true;
    for (const entry of this.pendingResponses.values()) this.finishCallTracking(entry);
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
      deleteAc.abort();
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
      const response = await this.baseFetch(this.url, { method: "DELETE", headers, redirect: "manual", signal });
      await response.body?.cancel().catch(() => {});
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

  private async runFetch(input: string | URL, init?: RequestInit): Promise<Response> {
    const method = (init?.method ?? "GET").toUpperCase();
    const ac = new AbortController();
    this.activeFetches.add(ac);
    const signals: AbortSignal[] = [ac.signal];
    if (init?.signal) signals.push(init.signal);
    if (method === "DELETE" && this.deleteAbort) signals.push(this.deleteAbort.signal);
    const combined = signals.length === 1 ? ac.signal : AbortSignal.any(signals);

    const sendState = findSendStateForBody(method, init, this.pendingSends);
    if (sendState && !sendState.written && sendState.isCall) {
      sendState.written = true;
      this.onMessageWritten?.(sendState.message);
    }

    let response: Response;
    try {
      response = await this.baseFetch(input, { ...init, redirect: "manual", signal: combined });
    } catch (err) {
      this.activeFetches.delete(ac);
      if (isPreConnectRefusal(err)) {
        const cleaned = new McpNotSentError(this.cleanText(err instanceof Error ? err.message : String(err)));
        if (sendState) sendState.notSentError = cleaned;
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
      if (!isSameOriginRedirect(input, response)) {
        if (sendState) sendState.sawUnfollowedRedirect = true;
        await response.body?.cancel().catch(() => {});
        throw new McpNotSentError(`Redirect refused for ${redirectHost(input, response, this.url)}.`);
      }
      return cappedErrorResponse(response, MAX_ERROR_BODY_BYTES);
    }

    if (!response.ok) {
      if (response.status === 401) {
        const bytes = await readResponseBytes(response, MAX_ERROR_BODY_BYTES, ERROR_BODY_TIMEOUT_MS);
        ac.abort();
        this.activeFetches.delete(ac);
        return new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
      }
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

    if (response.status === 202) {
      this.activeFetches.delete(ac);
      await response.body?.cancel().catch(() => {});
      if (sendState) {
        const msg = "the server accepted the request without answering (HTTP 202)";
        void this.terminate(msg);
        throw new Error(msg);
      }
      return new Response(null, { status: 202, statusText: response.statusText, headers: response.headers });
    }
    if (!response.body) {
      this.activeFetches.delete(ac);
      return response;
    }
    const media = mediaTypeOf(response.headers.get("content-type"));
    if (media === "application/json") {
      if (sendState) sendState.responseKind = "json";
      return wrapJsonResponse(response, this.streamHooks(ac));
    }
    if (media === "text/event-stream") {
      if (sendState) sendState.responseKind = "sse";
      return wrapSseResponse(response, this.streamHooks(ac), this.notifications, (bad) => {
        this.consecutiveBadEvents = bad ? this.consecutiveBadEvents + 1 : 0;
        return isTooManyBadEvents(this.consecutiveBadEvents);
      });
    }
    this.activeFetches.delete(ac);
    return cappedErrorResponse(response, MAX_ERROR_BODY_BYTES);
  }

  private cleanText(text: string): string {
    return cleanHttpText(text, this.url, this.secrets, this.maxErrorChars);
  }

  private cleanError(err: unknown): Error {
    return new Error(this.cleanText(err instanceof Error ? err.message : String(err)));
  }
}
