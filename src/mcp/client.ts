import {
  Client,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  type JSONRPCMessage,
} from "@modelcontextprotocol/client";
import type { OutsideItem } from "../outside/item.ts";
import type { OutsideLauncher } from "../outside/launch.ts";
import { OutsideProcessError } from "../outside/process.ts";
import { findNeedsLogin, hasAuthorizationHeader, HttpLink, McpNotSentError } from "./http-link.ts";
import { type CheckedFetch, type McpLink, type McpLogin } from "./link.ts";
import {
  cleanErrorText,
  isPlainObject,
  listMcpServer,
  resolveLimits,
  type McpFullListing,
  type OpenMcpClientLimits,
  type ResolvedLimits,
} from "./listing.ts";
import { resourceResultText, resultText } from "./result-text.ts";
import { LauncherTransport } from "./transport.ts";
import {
  McpConnectionLost,
  McpServerError,
  type McpCallResult,
  type McpClient,
  type McpProtocol,
  type McpServerEntry,
} from "./types.ts";

export {
  DEFAULT_CALL_TIMEOUT_MS,
  DEFAULT_HANDSHAKE_TIMEOUT_MS,
  DEFAULT_LIST_TIMEOUT_MS,
  DEFAULT_MAX_DESCRIPTION_CHARS,
  DEFAULT_MAX_ERROR_CHARS,
  DEFAULT_MAX_GUIDE_CHARS,
  DEFAULT_MAX_PAGES,
  DEFAULT_MAX_RESOURCES,
  DEFAULT_MAX_SCHEMA_BYTES,
  DEFAULT_MAX_TOOLS,
  DEFAULT_NO_NEWS_TIMEOUT_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  MAX_MIME_TYPE_CHARS,
  MAX_RESOURCE_NAME_CHARS,
  MAX_RESOURCE_URI_CHARS,
  type McpFullListing,
  type McpSkippedTool,
  type OpenMcpClientLimits,
} from "./listing.ts";

const CLIENT_NAME = "koichi";
const CLIENT_VERSION = "0.0.7";
const MAX_CALL_OUTPUT_BYTES = 16 * 1024 * 1024;
const INPUT_REQUEST_ERROR_MSG = "the server asked for more input, which is not supported";
const INPUT_REQUEST_LOST_MSG = "the server asked for more input after the call was sent";
const UNREADABLE_RESULT_LOST_MSG = "the server sent an answer Koichi could not read";
const INPUT_REQUEST_METHODS = new Set([
  "elicitation/create",
  "sampling/createMessage",
  "roots/list",
]);

export interface OpenMcpClientOptions {
  launcher: OutsideLauncher;
  item: OutsideItem;
  sessionId: string;
  projectRoot: string;
  protocolHint?: McpProtocol;
  signal?: AbortSignal;
  limits?: OpenMcpClientLimits;
  fetchFor?: (item: OutsideItem) => CheckedFetch;
  loginFor?: (entry: McpServerEntry) => McpLogin | undefined;
  entry?: McpServerEntry;
  env?: Readonly<Record<string, string | undefined>>;
  checkBeforeCall?: () => boolean;
}

interface ActiveCall {
  abort: () => void;
}

interface WriteState {
  written: boolean;
}

function isOutboundCallRequest(message: JSONRPCMessage): boolean {
  if (!isPlainObject(message)) return false;
  const rec = message as Record<string, unknown>;
  const method = rec["method"];
  return (method === "tools/call" || method === "resources/read") && rec["id"] !== undefined;
}

function isInboundRequest(message: JSONRPCMessage): message is JSONRPCMessage & { id: string | number; method: string } {
  if (!isPlainObject(message)) return false;
  const rec = message as Record<string, unknown>;
  const id = rec["id"];
  return (typeof id === "string" || typeof id === "number") && typeof rec["method"] === "string";
}

function createLink(opts: OpenMcpClientOptions, limits: ResolvedLimits): McpLink {
  if (opts.item.run.type === "http") {
    if (!opts.fetchFor) {
      throw new McpServerError(`Server "${opts.item.name}" cannot connect over HTTPS because no safe fetcher is configured.`);
    }
    const fetch = opts.fetchFor(opts.item);
    const login = hasAuthorizationHeader(opts.item) ? undefined : opts.loginFor?.(opts.entry ?? { item: opts.item });
    return new HttpLink({
      item: opts.item,
      fetch,
      ...(login ? { login } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(opts.limits?.maxLineBytes !== undefined ? { maxMessageBytes: opts.limits.maxLineBytes } : {}),
      maxErrorChars: limits.maxErrorChars,
    });
  }
  if (opts.item.run.type === "program") {
    return new LauncherTransport({
      launcher: opts.launcher,
      item: opts.item,
      sessionId: opts.sessionId,
      projectRoot: opts.projectRoot,
      startLimitMs: limits.handshakeTimeoutMs,
      maxLineBytes: opts.limits?.maxLineBytes,
      maxConsecutiveNonJson: opts.limits?.maxConsecutiveNonJson,
    });
  }
  throw new McpServerError(`Server "${opts.item.name}" cannot be started as an MCP server.`);
}

class McpClientImpl implements McpClient {
  readonly protocol: McpProtocol;
  private readonly serverName: string;
  private readonly client: Client;
  private readonly transport: McpLink;
  private readonly limits: ResolvedLimits;
  private readonly writeQueue: WriteState[];
  private readonly activeCalls: Set<ActiveCall>;
  private readonly checkBeforeCall?: () => boolean;
  private isClosed = false;
  private closePromise: Promise<void> | null = null;

  constructor(
    serverName: string,
    protocol: McpProtocol,
    client: Client,
    transport: McpLink,
    limits: ResolvedLimits,
    writeQueue: WriteState[],
    activeCalls: Set<ActiveCall>,
    checkBeforeCall?: () => boolean,
  ) {
    this.serverName = serverName;
    this.protocol = protocol;
    this.client = client;
    this.transport = transport;
    this.limits = limits;
    this.writeQueue = writeQueue;
    this.activeCalls = activeCalls;
    this.checkBeforeCall = checkBeforeCall;
    client.onclose = () => {
      this.isClosed = true;
    };
  }

  get closed(): boolean {
    return this.isClosed || this.transport.closed;
  }

  async list(signal?: AbortSignal): Promise<McpFullListing> {
    try {
      return await listMcpServer(
        this.serverName,
        this.protocol,
        this.client,
        this.transport as unknown as LauncherTransport,
        this.limits,
        () => this.closed,
        signal,
      );
    } catch (err) {
      const needsLogin = findNeedsLogin(err);
      if (needsLogin) throw needsLogin;
      if (err instanceof McpConnectionLost) await this.terminate();
      throw err;
    }
  }

  async call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
    const raw = await this.sendSingleRequest("tools/call", { name: tool, arguments: args }, signal);
    return resultText(raw);
  }

  async readResource(uri: string, signal?: AbortSignal): Promise<McpCallResult> {
    const raw = await this.sendSingleRequest("resources/read", { uri }, signal);
    return resourceResultText(raw);
  }

  close(): Promise<void> {
    return this.shutdown(false);
  }

  terminate(): Promise<void> {
    return this.shutdown(true);
  }

  private shutdown(immediate: boolean): Promise<void> {
    if (this.closePromise) {
      if (immediate) void this.transport.terminate().catch(() => {});
      return this.closePromise;
    }
    this.isClosed = true;
    this.closePromise = (async () => {
      try {
        await (immediate ? this.transport.terminate() : this.transport.close());
      } finally {
        await this.client.close().catch(() => {});
      }
    })();
    return this.closePromise;
  }

  private async sendSingleRequest(
    method: "tools/call" | "resources/read",
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) throw new McpServerError("the server connection is closed");
    if (this.checkBeforeCall && !this.checkBeforeCall()) {
      await this.terminate();
      throw new McpServerError(`Server "${this.serverName}" needs approval: search with server set to its name.`);
    }
    if (signal?.aborted) throw new McpServerError("the call was cancelled before it was sent");

    const writeState: WriteState = { written: false };
    let inputRequested = false;
    let abortedByCaller = false;
    const callAbort = new AbortController();
    const onCallerAbort = () => {
      abortedByCaller = true;
      callAbort.abort(signal?.reason);
    };
    signal?.addEventListener("abort", onCallerAbort, { once: true });

    const activeCall: ActiveCall = {
      abort: () => {
        inputRequested = true;
        callAbort.abort(new McpServerError(INPUT_REQUEST_ERROR_MSG));
      },
    };
    this.activeCalls.add(activeCall);
    this.writeQueue.push(writeState);

    try {
      const reqPromise = this.client.request(
        { method, params },
        {
          timeout: this.limits.noNewsTimeoutMs,
          maxTotalTimeout: this.limits.callTimeoutMs,
          resetTimeoutOnProgress: true,
          onprogress: () => {},
          signal: callAbort.signal,
        },
      );
      const res = await this.transport.watchCall(reqPromise, {
        limitMs: this.limits.callTimeoutMs,
        stallMs: this.limits.callTimeoutMs,
        maxOutputBytes: MAX_CALL_OUTPUT_BYTES,
      });
      if (inputRequested) {
        if (writeState.written) throw new McpConnectionLost(INPUT_REQUEST_LOST_MSG);
        throw new McpServerError(INPUT_REQUEST_ERROR_MSG);
      }
      return res;
    } catch (err) {
      const needsLogin = findNeedsLogin(err);
      if (needsLogin) throw needsLogin;
      if (err instanceof McpNotSentError) {
        throw new McpServerError(cleanErrorText(err.message, this.limits.maxErrorChars));
      }
      if (inputRequested) {
        if (writeState.written) throw new McpConnectionLost(INPUT_REQUEST_LOST_MSG);
        throw new McpServerError(INPUT_REQUEST_ERROR_MSG);
      }
      if (err instanceof SdkError && err.code === SdkErrorCode.UnsupportedResultType) {
        if (writeState.written) throw new McpConnectionLost(INPUT_REQUEST_LOST_MSG);
        throw new McpServerError(INPUT_REQUEST_ERROR_MSG);
      }
      if (err instanceof ProtocolError) {
        throw new McpServerError(cleanErrorText(err.message, this.limits.maxErrorChars));
      }
      if (err instanceof SdkError && err.code === SdkErrorCode.InvalidResult) {
        if (writeState.written) throw new McpConnectionLost(UNREADABLE_RESULT_LOST_MSG);
        throw new McpServerError(cleanErrorText(err.message, this.limits.maxErrorChars));
      }
      const timedOut =
        !abortedByCaller &&
        ((err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout) ||
          err instanceof OutsideProcessError);
      if (timedOut) {
        await this.terminate();
      }
      const msg = cleanErrorText(err instanceof Error ? err.message : String(err), this.limits.maxErrorChars);
      if (!writeState.written) {
        throw new McpServerError(msg);
      }
      throw new McpConnectionLost(msg);
    } finally {
      signal?.removeEventListener("abort", onCallerAbort);
      this.activeCalls.delete(activeCall);
      const idx = this.writeQueue.indexOf(writeState);
      if (idx !== -1) this.writeQueue.splice(idx, 1);
    }
  }
}

export async function openMcpClient(opts: OpenMcpClientOptions): Promise<McpClientImpl> {
  if (opts.signal?.aborted) {
    throw new McpServerError("starting the server was cancelled");
  }
  const limits = resolveLimits(opts.limits);
  const transport = createLink(opts, limits);

  const activeCalls = new Set<ActiveCall>();
  const writeQueue: WriteState[] = [];

  const client = new Client(
    { name: CLIENT_NAME, version: CLIENT_VERSION },
    {
      capabilities: {},
      openTelemetry: false,
      inputRequired: { autoFulfill: false },
      versionNegotiation: opts.protocolHint === "legacy"
        ? { mode: "legacy" }
        : {
            mode: "auto",
            probe: { timeoutMs: limits.probeTimeoutMs, maxRetries: 0 },
          },
    },
  );

  const notifyInputRequested = (): void => {
    for (const active of [...activeCalls]) active.abort();
  };

  client.fallbackRequestHandler = async (request) => {
    if (INPUT_REQUEST_METHODS.has(request.method)) {
      notifyInputRequested();
      throw new ProtocolError(ProtocolErrorCode.MethodNotFound, "this client does not support input requests");
    }
    throw new ProtocolError(ProtocolErrorCode.MethodNotFound, "Method not found");
  };

  const baseSend = transport.send.bind(transport);
  transport.onMessageWritten = (message) => {
    if (!isOutboundCallRequest(message)) return;
    const state = writeQueue.shift();
    if (state) state.written = true;
  };

  transport.onmessage = (message) => {
    if (!isInboundRequest(message) || !INPUT_REQUEST_METHODS.has(message.method)) return;
    notifyInputRequested();
    if (client.getProtocolEra() === "modern") {
      void baseSend({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: ProtocolErrorCode.MethodNotFound, message: "this client does not support input requests" },
      }).catch(() => {});
    }
  };

  const connectAbort = new AbortController();
  let rejectCancelled: ((err: Error) => void) | null = null;
  const cancelledPromise = new Promise<never>((_, reject) => {
    rejectCancelled = reject;
  });
  void cancelledPromise.catch(() => {});
  let cancelled = false;
  const onCallerAbort = () => {
    if (cancelled) return;
    cancelled = true;
    connectAbort.abort(opts.signal?.reason);
    void transport.terminate().catch(() => {});
    rejectCancelled?.(new McpServerError("starting the server was cancelled"));
  };
  if (opts.signal?.aborted) onCallerAbort();
  else opts.signal?.addEventListener("abort", onCallerAbort, { once: true });

  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const deadlinePromise = new Promise<never>((_, reject) => {
    deadlineTimer = setTimeout(() => {
      timedOut = true;
      const err = new McpServerError(`the server did not finish starting within ${limits.handshakeTimeoutMs} ms`);
      connectAbort.abort(err);
      void transport.terminate().catch(() => {});
      reject(err);
    }, limits.handshakeTimeoutMs);
  });

  try {
    const connectPromise = client.connect(transport, {
      timeout: limits.handshakeTimeoutMs,
      signal: connectAbort.signal,
    });
    void connectPromise.catch(() => {});
    if (opts.signal?.aborted) onCallerAbort();
    await Promise.race([connectPromise, cancelledPromise, deadlinePromise]);
    if (cancelled || opts.signal?.aborted) throw new McpServerError("starting the server was cancelled");
    transport.ready();
  } catch (err) {
    await transport.terminate().catch(() => {});
    await client.close().catch(() => {});
    const needsLogin = findNeedsLogin(err);
    if (needsLogin) throw needsLogin;
    if (err instanceof McpServerError) throw err;
    if (timedOut) {
      throw new McpServerError(`the server did not finish starting within ${limits.handshakeTimeoutMs} ms`);
    }
    if (cancelled || opts.signal?.aborted) {
      throw new McpServerError("starting the server was cancelled");
    }
    const msg = cleanErrorText(err instanceof Error ? err.message : String(err), limits.maxErrorChars);
    throw new McpServerError(msg);
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    opts.signal?.removeEventListener("abort", onCallerAbort);
  }

  const protocol: McpProtocol = client.getProtocolEra() === "modern" ? "2026-07-28" : "legacy";
  return new McpClientImpl(opts.item.name, protocol, client, transport, limits, writeQueue, activeCalls, opts.checkBeforeCall);
}

/** Stops a client's server at once, without the normal shutdown wait. */
export function terminateMcpClient(client: McpClient): Promise<void> {
  return client instanceof McpClientImpl ? client.terminate() : client.close();
}
