import {
  Client,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  type JSONRPCMessage,
  type ServerCapabilities,
} from "@modelcontextprotocol/client";
import type { OutsideItem } from "../outside/item.ts";
import type { OutsideLauncher } from "../outside/launch.ts";
import { resourceResultText, resultText } from "./result-text.ts";
import { LauncherTransport } from "./transport.ts";
import {
  MCP_NAME_SEPARATOR,
  McpConnectionLost,
  McpServerError,
  type McpCallResult,
  type McpClient,
  type McpListing,
  type McpProtocol,
  type McpResourceInfo,
  type McpToolDefinition,
  type McpToolHints,
} from "./types.ts";

const CLIENT_NAME = "koichi";
const CLIENT_VERSION = "0.0.7";

export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 8_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 8_000;
export const DEFAULT_LIST_TIMEOUT_MS = 30_000;
export const DEFAULT_CALL_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_NO_NEWS_TIMEOUT_MS = 120 * 1000;
export const DEFAULT_MAX_TOOLS = 500;
export const DEFAULT_MAX_RESOURCES = 500;
export const DEFAULT_MAX_PAGES = 50;
export const DEFAULT_MAX_DESCRIPTION_CHARS = 4_000;
export const DEFAULT_MAX_GUIDE_CHARS = 20_000;
export const DEFAULT_MAX_SCHEMA_BYTES = 100 * 1024;
export const DEFAULT_MAX_ERROR_CHARS = 2_000;
const MAX_CALL_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_LIST_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_HINT_TITLE_CHARS = 200;

const FINAL_TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const INPUT_REQUEST_ERROR_MSG = "the server asked for more input, which is not supported";
const INPUT_REQUEST_METHODS = new Set([
  "elicitation/create",
  "sampling/createMessage",
  "roots/list",
]);

export interface McpSkippedTool {
  name: string;
  reason: string;
}

export interface McpFullListing extends McpListing {
  skipped: McpSkippedTool[];
}

export interface OpenMcpClientLimits {
  handshakeTimeoutMs?: number;
  probeTimeoutMs?: number;
  listTimeoutMs?: number;
  callTimeoutMs?: number;
  noNewsTimeoutMs?: number;
  maxLineBytes?: number;
  maxConsecutiveNonJson?: number;
  maxTools?: number;
  maxResources?: number;
  maxPages?: number;
  maxDescriptionChars?: number;
  maxGuideChars?: number;
  maxSchemaBytes?: number;
  maxErrorChars?: number;
}

export interface OpenMcpClientOptions {
  launcher: OutsideLauncher;
  item: OutsideItem;
  sessionId: string;
  projectRoot: string;
  protocolHint?: McpProtocol;
  signal?: AbortSignal;
  limits?: OpenMcpClientLimits;
}

interface ActiveCall {
  abort: () => void;
}

interface WriteState {
  written: boolean;
}

interface ResolvedLimits {
  handshakeTimeoutMs: number;
  probeTimeoutMs: number;
  listTimeoutMs: number;
  callTimeoutMs: number;
  noNewsTimeoutMs: number;
  maxTools: number;
  maxResources: number;
  maxPages: number;
  maxDescriptionChars: number;
  maxGuideChars: number;
  maxSchemaBytes: number;
  maxErrorChars: number;
}

function resolveLimits(input?: OpenMcpClientLimits): ResolvedLimits {
  const handshakeTimeoutMs = input?.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  return {
    handshakeTimeoutMs,
    probeTimeoutMs: input?.probeTimeoutMs ?? Math.min(DEFAULT_PROBE_TIMEOUT_MS, handshakeTimeoutMs),
    listTimeoutMs: input?.listTimeoutMs ?? DEFAULT_LIST_TIMEOUT_MS,
    callTimeoutMs: input?.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS,
    noNewsTimeoutMs: input?.noNewsTimeoutMs ?? DEFAULT_NO_NEWS_TIMEOUT_MS,
    maxTools: input?.maxTools ?? DEFAULT_MAX_TOOLS,
    maxResources: input?.maxResources ?? DEFAULT_MAX_RESOURCES,
    maxPages: input?.maxPages ?? DEFAULT_MAX_PAGES,
    maxDescriptionChars: input?.maxDescriptionChars ?? DEFAULT_MAX_DESCRIPTION_CHARS,
    maxGuideChars: input?.maxGuideChars ?? DEFAULT_MAX_GUIDE_CHARS,
    maxSchemaBytes: input?.maxSchemaBytes ?? DEFAULT_MAX_SCHEMA_BYTES,
    maxErrorChars: input?.maxErrorChars ?? DEFAULT_MAX_ERROR_CHARS,
  };
}

function cutText(text: string, maxChars: number): string {
  return text.length > maxChars ? text.slice(0, maxChars) : text;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function pickHints(raw: unknown): McpToolHints | undefined {
  if (!isPlainObject(raw)) return undefined;
  const hints: McpToolHints = {};
  if (typeof raw["title"] === "string") hints.title = cutText(raw["title"], MAX_HINT_TITLE_CHARS);
  if (typeof raw["readOnlyHint"] === "boolean") hints.readOnlyHint = raw["readOnlyHint"];
  if (typeof raw["destructiveHint"] === "boolean") hints.destructiveHint = raw["destructiveHint"];
  if (typeof raw["idempotentHint"] === "boolean") hints.idempotentHint = raw["idempotentHint"];
  if (typeof raw["openWorldHint"] === "boolean") hints.openWorldHint = raw["openWorldHint"];
  return Object.keys(hints).length > 0 ? hints : undefined;
}

function normalizeResource(raw: unknown, template: boolean, maxDescriptionChars: number): McpResourceInfo | undefined {
  if (!isPlainObject(raw)) return undefined;
  const uriKey = template ? "uriTemplate" : "uri";
  const uri = raw[uriKey];
  const name = raw["name"];
  if (typeof uri !== "string" || uri.length === 0 || typeof name !== "string") return undefined;
  const info: McpResourceInfo = { uri, name };
  if (typeof raw["description"] === "string" && raw["description"].length > 0) {
    info.description = cutText(raw["description"], maxDescriptionChars);
  }
  if (typeof raw["mimeType"] === "string" && raw["mimeType"].length > 0) {
    info.mimeType = raw["mimeType"];
  }
  if (template) info.template = true;
  return info;
}

function normalizeTools(
  serverName: string,
  rawTools: unknown[],
  limits: ResolvedLimits,
): { tools: McpToolDefinition[]; skipped: McpSkippedTool[] } {
  const skipped: McpSkippedTool[] = [];
  const candidates: Array<{ finalName: string; def: McpToolDefinition }> = [];
  const lowerCounts = new Map<string, number>();

  for (const raw of rawTools) {
    if (!isPlainObject(raw)) {
      skipped.push({ name: "", reason: "tool entry is not an object" });
      continue;
    }
    const name = raw["name"];
    if (typeof name !== "string" || name.length === 0) {
      skipped.push({ name: typeof name === "string" ? name : "", reason: "tool name is missing" });
      continue;
    }
    const finalName = `${serverName}${MCP_NAME_SEPARATOR}${name}`;
    if (!FINAL_TOOL_NAME_RE.test(finalName)) {
      const reason = finalName.length > 64
        ? "final tool name is longer than 64 characters"
        : "final tool name contains characters outside A-Z, a-z, 0-9, _ and -";
      skipped.push({ name, reason });
      continue;
    }
    const key = finalName.toLowerCase();
    lowerCounts.set(key, (lowerCounts.get(key) ?? 0) + 1);

    const schema = raw["inputSchema"];
    if (!isPlainObject(schema)) {
      skipped.push({ name, reason: "input schema is not an object" });
      continue;
    }
    let schemaJson: string;
    try {
      schemaJson = JSON.stringify(schema);
    } catch {
      skipped.push({ name, reason: "input schema could not be serialized as JSON" });
      continue;
    }
    if (Buffer.byteLength(schemaJson, "utf8") > limits.maxSchemaBytes) {
      skipped.push({ name, reason: "input schema is larger than 100 KB" });
      continue;
    }

    const description = typeof raw["description"] === "string"
      ? cutText(raw["description"], limits.maxDescriptionChars)
      : "";
    const hints = pickHints(raw["annotations"]);
    const def: McpToolDefinition = {
      name,
      description,
      inputSchema: JSON.parse(schemaJson) as Record<string, unknown>,
      ...(hints ? { hints } : {}),
    };
    candidates.push({ finalName, def });
  }

  const tools: McpToolDefinition[] = [];
  for (const candidate of candidates) {
    if ((lowerCounts.get(candidate.finalName.toLowerCase()) ?? 0) > 1) {
      skipped.push({ name: candidate.def.name, reason: "name clashes with another tool when ignoring case" });
      continue;
    }
    tools.push(candidate.def);
  }
  return { tools, skipped };
}

class McpClientImpl implements McpClient {
  readonly protocol: McpProtocol;
  private readonly serverName: string;
  private readonly client: Client;
  private readonly transport: LauncherTransport;
  private readonly limits: ResolvedLimits;
  private readonly writeQueue: WriteState[];
  private readonly activeCalls: Set<ActiveCall>;
  private isClosed = false;
  private closePromise: Promise<void> | null = null;

  constructor(
    serverName: string,
    protocol: McpProtocol,
    client: Client,
    transport: LauncherTransport,
    limits: ResolvedLimits,
    writeQueue: WriteState[],
    activeCalls: Set<ActiveCall>,
  ) {
    this.serverName = serverName;
    this.protocol = protocol;
    this.client = client;
    this.transport = transport;
    this.limits = limits;
    this.writeQueue = writeQueue;
    this.activeCalls = activeCalls;
    client.onclose = () => {
      this.isClosed = true;
    };
  }

  get closed(): boolean {
    return this.isClosed || this.transport.closed;
  }

  async list(signal?: AbortSignal): Promise<McpFullListing> {
    if (this.closed) throw new McpServerError("the server connection is closed");
    const caps: ServerCapabilities | undefined = this.client.getServerCapabilities();

    const rawTools = caps?.tools
      ? await this.paginate("tools/list", "tools", this.limits.maxTools, signal)
      : [];
    const { tools, skipped } = normalizeTools(this.serverName, rawTools, this.limits);

    const resources: McpResourceInfo[] = [];
    if (caps?.resources) {
      const remaining1 = this.limits.maxResources - resources.length;
      if (remaining1 > 0) {
        const rawResources = await this.paginate("resources/list", "resources", remaining1, signal);
        for (const raw of rawResources) {
          if (resources.length >= this.limits.maxResources) break;
          const info = normalizeResource(raw, false, this.limits.maxDescriptionChars);
          if (info) resources.push(info);
        }
      }
      const remaining2 = this.limits.maxResources - resources.length;
      if (remaining2 > 0) {
        const rawTemplates = await this.paginate("resources/templates/list", "resourceTemplates", remaining2, signal);
        for (const raw of rawTemplates) {
          if (resources.length >= this.limits.maxResources) break;
          const info = normalizeResource(raw, true, this.limits.maxDescriptionChars);
          if (info) resources.push(info);
        }
      }
    }

    const rawGuide = this.client.getInstructions();
    const guide = typeof rawGuide === "string" && rawGuide.length > 0
      ? cutText(rawGuide, this.limits.maxGuideChars)
      : undefined;

    return {
      protocol: this.protocol,
      ...(guide !== undefined ? { guide } : {}),
      tools,
      resources,
      skipped,
    };
  }

  async call(tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpCallResult> {
    const raw = await this.sendSingleRequest(
      "tools/call",
      { name: tool, arguments: args },
      signal,
    );
    return resultText(raw);
  }

  async readResource(uri: string, signal?: AbortSignal): Promise<McpCallResult> {
    const raw = await this.sendSingleRequest("resources/read", { uri }, signal);
    return resourceResultText(raw);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.isClosed = true;
    this.closePromise = (async () => {
      try {
        await this.transport.close();
      } finally {
        await this.client.close().catch(() => {});
      }
    })();
    return this.closePromise;
  }

  private async paginate(
    method: "tools/list" | "resources/list" | "resources/templates/list",
    field: "tools" | "resources" | "resourceTemplates",
    maxItems: number,
    signal?: AbortSignal,
  ): Promise<unknown[]> {
    const collected: unknown[] = [];
    const seenCursors = new Set<string>();
    let prevItems: unknown[] | undefined;
    let cursor: string | undefined;

    for (let page = 0; page < this.limits.maxPages && collected.length < maxItems; page++) {
      if (this.closed) throw new McpConnectionLost("the server connection ended while listing");
      if (signal?.aborted) throw new McpServerError("listing was cancelled");
      let result: unknown;
      try {
        const req = cursor !== undefined ? { method, params: { cursor } } : { method };
        const reqPromise = this.client.request(req, { timeout: this.limits.listTimeoutMs, signal });
        result = await this.transport.watchCall(reqPromise, {
          limitMs: this.limits.listTimeoutMs,
          stallMs: this.limits.listTimeoutMs,
          maxOutputBytes: MAX_LIST_OUTPUT_BYTES,
        });
      } catch (err) {
        if (err instanceof ProtocolError && err.code === ProtocolErrorCode.MethodNotFound) {
          return collected;
        }
        if (err instanceof ProtocolError) {
          throw new McpServerError(cutText(err.message, this.limits.maxErrorChars));
        }
        if (err instanceof SdkError && err.code === SdkErrorCode.InvalidResult) {
          throw new McpServerError(cutText(err.message, this.limits.maxErrorChars));
        }
        throw new McpConnectionLost(cutText(err instanceof Error ? err.message : String(err), this.limits.maxErrorChars));
      }

      if (!isPlainObject(result)) break;
      const items = result[field];
      const next = result["nextCursor"];
      const repeatedCursor = typeof next === "string" && seenCursors.has(next);
      const isDuplicateLoopPage =
        typeof next === "string" &&
        next === cursor &&
        Array.isArray(items) &&
        prevItems !== undefined &&
        JSON.stringify(items) === JSON.stringify(prevItems);
      if (Array.isArray(items) && !isDuplicateLoopPage) {
        for (const item of items) {
          if (collected.length >= maxItems) break;
          collected.push(item);
        }
        prevItems = items;
      }
      if (typeof next !== "string" || next.length === 0 || repeatedCursor) break;
      seenCursors.add(next);
      cursor = next;
    }

    return collected;
  }

  private async sendSingleRequest(
    method: "tools/call" | "resources/read",
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (this.closed) throw new McpServerError("the server connection is closed");
    if (signal?.aborted) throw new McpServerError("the call was cancelled before it was sent");

    const writeState: WriteState = { written: false };
    let inputRequested = false;
    const callAbort = new AbortController();
    const onCallerAbort = () => callAbort.abort(signal?.reason);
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
      if (inputRequested) throw new McpServerError(INPUT_REQUEST_ERROR_MSG);
      return res;
    } catch (err) {
      if (inputRequested) throw new McpServerError(INPUT_REQUEST_ERROR_MSG);
      if (err instanceof SdkError && err.code === SdkErrorCode.UnsupportedResultType) {
        throw new McpServerError(INPUT_REQUEST_ERROR_MSG);
      }
      if (err instanceof ProtocolError) {
        throw new McpServerError(cutText(err.message, this.limits.maxErrorChars));
      }
      if (err instanceof SdkError && err.code === SdkErrorCode.InvalidResult) {
        throw new McpServerError(cutText(err.message, this.limits.maxErrorChars));
      }
      const msg = cutText(err instanceof Error ? err.message : String(err), this.limits.maxErrorChars);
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
  const transport = new LauncherTransport({
    launcher: opts.launcher,
    item: opts.item,
    sessionId: opts.sessionId,
    projectRoot: opts.projectRoot,
    startLimitMs: limits.handshakeTimeoutMs,
    maxLineBytes: opts.limits?.maxLineBytes,
    maxConsecutiveNonJson: opts.limits?.maxConsecutiveNonJson,
  });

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
  const onCallerAbort = () => connectAbort.abort(opts.signal?.reason);
  opts.signal?.addEventListener("abort", onCallerAbort, { once: true });

  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const deadlinePromise = new Promise<never>((_, reject) => {
    deadlineTimer = setTimeout(() => {
      timedOut = true;
      const err = new McpServerError(`the server did not finish starting within ${limits.handshakeTimeoutMs} ms`);
      connectAbort.abort(err);
      reject(err);
    }, limits.handshakeTimeoutMs);
  });

  try {
    await Promise.race([
      client.connect(transport, {
        timeout: limits.handshakeTimeoutMs,
        signal: connectAbort.signal,
      }),
      deadlinePromise,
    ]);
    transport.ready();
  } catch (err) {
    await transport.close().catch(() => {});
    await client.close().catch(() => {});
    if (err instanceof McpServerError) throw err;
    if (timedOut) {
      throw new McpServerError(`the server did not finish starting within ${limits.handshakeTimeoutMs} ms`);
    }
    if (opts.signal?.aborted) {
      throw new McpServerError("starting the server was cancelled");
    }
    const msg = cutText(err instanceof Error ? err.message : String(err), limits.maxErrorChars);
    throw new McpServerError(msg);
  } finally {
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    opts.signal?.removeEventListener("abort", onCallerAbort);
  }

  const protocol: McpProtocol = client.getProtocolEra() === "modern" ? "2026-07-28" : "legacy";
  return new McpClientImpl(opts.item.name, protocol, client, transport, limits, writeQueue, activeCalls);
}
