import {
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  type Client,
  type ServerCapabilities,
} from "@modelcontextprotocol/client";
import { escapeUntrustedMarkers } from "../context/markers.ts";
import { scrubStringWithFlag } from "../core/scrub.ts";
import { sanitizeText } from "../core/text-sanitize.ts";
import type { McpLink } from "./link.ts";
import {
  MCP_NAME_SEPARATOR,
  McpConnectionLost,
  McpServerError,
  type McpListing,
  type McpProtocol,
  type McpResourceInfo,
  type McpToolDefinition,
  type McpToolHints,
} from "./types.ts";

export const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;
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
export const MAX_RESOURCE_NAME_CHARS = 200;
export const MAX_RESOURCE_URI_CHARS = 2_000;
export const MAX_MIME_TYPE_CHARS = 100;

const MAX_LIST_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_HINT_TITLE_CHARS = 200;
const FINAL_TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RESERVED_TOOL_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const RESOURCE_TOOL_NAME = "resource";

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

export interface ResolvedLimits {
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

export function resolveLimits(input?: OpenMcpClientLimits): ResolvedLimits {
  const handshakeTimeoutMs = input?.handshakeTimeoutMs ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
  const maxProbe = Math.min(DEFAULT_PROBE_TIMEOUT_MS, Math.floor(handshakeTimeoutMs / 2));
  return {
    handshakeTimeoutMs,
    probeTimeoutMs: input?.probeTimeoutMs ?? maxProbe,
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

export function cutText(text: string, maxChars: number): string {
  const scrubbed = scrubStringWithFlag(text).out;
  return scrubbed.length > maxChars ? scrubbed.slice(0, maxChars) : scrubbed;
}

/** Error text a server may control: hidden characters gone, secrets scrubbed, markers escaped, then cut. */
export function cleanErrorText(text: string, maxChars: number): string {
  const cleaned = escapeUntrustedMarkers(scrubStringWithFlag(sanitizeText(text)).out);
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
  if (typeof uri !== "string" || uri.length === 0 || uri.length > MAX_RESOURCE_URI_CHARS) return undefined;
  if (typeof name !== "string") return undefined;
  const info: McpResourceInfo = { uri, name: cutText(name, MAX_RESOURCE_NAME_CHARS) };
  if (typeof raw["description"] === "string" && raw["description"].length > 0) {
    info.description = cutText(raw["description"], maxDescriptionChars);
  }
  if (typeof raw["mimeType"] === "string" && raw["mimeType"].length > 0) {
    info.mimeType = cutText(raw["mimeType"], MAX_MIME_TYPE_CHARS);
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
    if (RESERVED_TOOL_NAMES.has(name.toLowerCase())) {
      skipped.push({ name, reason: "tool name is reserved" });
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
    const key = finalName.toLowerCase();
    lowerCounts.set(key, (lowerCounts.get(key) ?? 0) + 1);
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

async function paginate(
  client: Client,
  transport: Pick<McpLink, "watchCall">,
  limits: ResolvedLimits,
  method: "tools/list" | "resources/list" | "resources/templates/list",
  field: "tools" | "resources" | "resourceTemplates",
  maxItems: number,
  isClosed: () => boolean,
  signal?: AbortSignal,
): Promise<unknown[]> {
  const collected: unknown[] = [];
  const seenCursors = new Set<string>();
  let prevItems: unknown[] | undefined;
  let cursor: string | undefined;

  for (let page = 0; page < limits.maxPages && collected.length < maxItems; page++) {
    if (isClosed()) throw new McpConnectionLost("the server connection ended while listing");
    if (signal?.aborted) throw new McpServerError("listing was cancelled");
    let result: unknown;
    try {
      const req = cursor !== undefined ? { method, params: { cursor } } : { method };
      const reqPromise = client.request(req, { timeout: limits.listTimeoutMs, signal });
      result = await transport.watchCall(reqPromise, {
        limitMs: limits.listTimeoutMs,
        stallMs: limits.listTimeoutMs,
        maxOutputBytes: MAX_LIST_OUTPUT_BYTES,
      });
    } catch (err) {
      if (err instanceof ProtocolError && err.code === ProtocolErrorCode.MethodNotFound) {
        return collected;
      }
      if (err instanceof ProtocolError) {
        throw new McpServerError(cleanErrorText(err.message, limits.maxErrorChars));
      }
      if (err instanceof SdkError && err.code === SdkErrorCode.InvalidResult) {
        throw new McpServerError(cleanErrorText(err.message, limits.maxErrorChars));
      }
      throw new McpConnectionLost(cleanErrorText(err instanceof Error ? err.message : String(err), limits.maxErrorChars));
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

export async function listMcpServer(
  serverName: string,
  protocol: McpProtocol,
  client: Client,
  transport: Pick<McpLink, "watchCall">,
  limits: ResolvedLimits,
  isClosed: () => boolean,
  signal?: AbortSignal,
): Promise<McpFullListing> {
  if (isClosed()) throw new McpServerError("the server connection is closed");
  const caps: ServerCapabilities | undefined = client.getServerCapabilities();

  const rawTools = caps?.tools
    ? await paginate(client, transport, limits, "tools/list", "tools", limits.maxTools, isClosed, signal)
    : [];
  const { tools, skipped } = normalizeTools(serverName, rawTools, limits);

  const resources: McpResourceInfo[] = [];
  const resourceNameTaken = tools.some((t) => t.name.toLowerCase() === RESOURCE_TOOL_NAME && t.name !== RESOURCE_TOOL_NAME);
  if (caps?.resources && !resourceNameTaken) {
    const remaining1 = limits.maxResources - resources.length;
    if (remaining1 > 0) {
      const rawResources = await paginate(client, transport, limits, "resources/list", "resources", remaining1, isClosed, signal);
      for (const raw of rawResources) {
        if (resources.length >= limits.maxResources) break;
        const info = normalizeResource(raw, false, limits.maxDescriptionChars);
        if (info) resources.push(info);
      }
    }
    const remaining2 = limits.maxResources - resources.length;
    if (remaining2 > 0) {
      const rawTemplates = await paginate(client, transport, limits, "resources/templates/list", "resourceTemplates", remaining2, isClosed, signal);
      for (const raw of rawTemplates) {
        if (resources.length >= limits.maxResources) break;
        const info = normalizeResource(raw, true, limits.maxDescriptionChars);
        if (info) resources.push(info);
      }
    }
  }

  const rawGuide = client.getInstructions();
  const guide = typeof rawGuide === "string" && rawGuide.length > 0
    ? cutText(rawGuide, limits.maxGuideChars)
    : undefined;

  return {
    protocol,
    ...(guide !== undefined ? { guide } : {}),
    tools,
    resources,
    skipped,
  };
}
