import { escapeUntrustedMarkers } from "../context/markers.ts";
import { scrubStringWithFlag } from "../core/scrub.ts";
import { isStrippedFormatCodePoint, sanitizeText } from "../core/text-sanitize.ts";
import { defineTool, MAX_ADDED_DESCRIPTION } from "../tools/added-tools.ts";
import { deriveValidate, type ToolDef } from "../tools/contracts.ts";
import { jsonSchemaInput, type JsonSchemaInput } from "../tools/json-schema-input.ts";
import { definitionHash } from "./definitions.ts";
import { MAX_RESOURCE_URI_CHARS } from "./listing.ts";
import {
  MCP_NAME_SEPARATOR,
  type McpCallContext,
  type McpCallResult,
  type McpResourceInfo,
  type McpSet,
  type McpToolDefinition,
  type McpToolState,
} from "./types.ts";

export interface McpToolExecution {
  server: string;
  tool: string;
  defHash: string;
  isResource: boolean;
  args: Record<string, unknown>;
}

export type McpRunCall = (
  mcp: McpSet,
  exec: McpToolExecution,
  ctx: McpCallContext,
) => Promise<McpCallResult>;

export const RESOURCE_TOOL_NAME = "resource";
export const RESOURCE_ERROR_PREFIX = "The server reported an error:";
export const RESOURCE_TOOL_DESCRIPTION = "Read a resource listed by this server using its uri.";
export const RESOURCE_TOOL_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    uri: { type: "string", minLength: 1, maxLength: MAX_RESOURCE_URI_CHARS },
  },
  required: ["uri"],
  additionalProperties: false,
};

const RESOURCE_TOOL_DEF: McpToolDefinition = {
  name: RESOURCE_TOOL_NAME,
  description: RESOURCE_TOOL_DESCRIPTION,
  inputSchema: RESOURCE_TOOL_SCHEMA,
};

export const RESOURCE_TOOL_DEF_HASH = definitionHash(RESOURCE_TOOL_DEF);

const MAX_TEMPLATE_PARTS = 40;
const CONTROL_CHARS = /[\0\r\n]/;
const MAX_CLEAN_TOOL_NAME_CHARS = 128;

export interface CleanServerTextOptions {
  maxChars?: number;
  suffix?: string | ((cut: number) => string);
  oneLine?: boolean;
  showHidden?: boolean;
}

function visibleHidden(ch: string): string {
  const cp = ch.codePointAt(0)!;
  const hidden =
    cp <= 0x1f ||
    cp === 0x7f ||
    (cp >= 0x80 && cp <= 0x9f) ||
    isStrippedFormatCodePoint(cp);
  if (!hidden) return ch;
  if (cp <= 0xffff) return `\\u${cp.toString(16).padStart(4, "0")}`;
  const rest = cp - 0x10000;
  const hi = 0xd800 + (rest >> 10);
  const lo = 0xdc00 + (rest & 0x3ff);
  return `\\u${hi.toString(16)}\\u${lo.toString(16)}`;
}

/** Cleans text a server controls: hidden characters out, secrets scrubbed, markers escaped, then cut. */
export function cleanServerText(raw: unknown, opts: CleanServerTextOptions = {}): string {
  const source = typeof raw === "string" ? raw : String(raw ?? "");
  let text: string;
  if (opts.showHidden) {
    const scrubbed = scrubStringWithFlag(source).out;
    let shown = "";
    for (const ch of scrubbed) shown += visibleHidden(ch);
    text = escapeUntrustedMarkers(shown);
  } else {
    text = escapeUntrustedMarkers(scrubStringWithFlag(sanitizeText(source)).out);
  }
  if (opts.oneLine) text = text.replace(/\s+/g, " ").trim();
  if (opts.maxChars !== undefined) {
    const chars = Array.from(text);
    if (chars.length > opts.maxChars) {
      const cut = chars.length - opts.maxChars;
      const suffix = typeof opts.suffix === "function" ? opts.suffix(cut) : (opts.suffix ?? "…");
      text = chars.slice(0, opts.maxChars).join("") + suffix;
    }
  }
  return opts.oneLine ? text.trim() : text;
}

export function cleanMcpToolName(raw: unknown): string {
  return cleanServerText(raw, { oneLine: true, maxChars: MAX_CLEAN_TOOL_NAME_CHARS - 1, suffix: "…" });
}

export function mcpToolFinalName(server: string, tool: string): string {
  return `${server}${MCP_NAME_SEPARATOR}${tool}`;
}

export function splitMcpToolName(finalName: string): { server: string; tool: string } | null {
  if (typeof finalName !== "string") return null;
  const sep = finalName.indexOf(MCP_NAME_SEPARATOR);
  if (sep <= 0) return null;
  const server = finalName.slice(0, sep);
  const tool = finalName.slice(sep + MCP_NAME_SEPARATOR.length);
  if (tool.length === 0) return null;
  return { server, tool };
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function cleanMcpGuide(text: string, maxChars = 4_000): string {
  return cleanServerText(text, {
    maxChars,
    suffix: `\n…(guide cut at ${maxChars.toLocaleString("en-US")} characters)`,
  }).trim();
}

export function shortMcpError(err: unknown): string {
  return cleanServerText(err instanceof Error ? err.message : String(err), {
    oneLine: true,
    maxChars: 200,
    suffix: "…",
  }) || "unknown error";
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = new Array<number>(n + 1);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n]!;
}

export function nearestMcpToolNames(target: string, candidates: readonly string[], limit = 5): string[] {
  const lower = target.toLowerCase();
  const tokens = lower.split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
  return candidates
    .map((name) => {
      const cand = name.toLowerCase();
      let score = editDistance(lower, cand);
      if (cand.includes(lower) || lower.includes(cand)) score -= 5;
      for (const tok of tokens) if (cand.includes(tok)) score -= 2;
      return { name, score };
    })
    .sort((a, b) => a.score - b.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, limit)
    .map((entry) => entry.name);
}

export async function runWithLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = next++;
      if (idx >= items.length) return;
      await fn(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

export function formatMcpCallResult(result: McpCallResult): string {
  if (!result.isError) return result.text;
  return result.text.length > 0 ? `${RESOURCE_ERROR_PREFIX} ${result.text}` : RESOURCE_ERROR_PREFIX;
}

function safeDescription(raw: string, server: string, tool: string): string {
  const escaped = cleanServerText(raw, { maxChars: MAX_ADDED_DESCRIPTION - 1, suffix: "…" }).trim();
  if (escaped.length === 0) return `Tool "${cleanMcpToolName(tool)}" from server "${server}".`;
  return escaped;
}

function makeMcpToolDef(input: {
  server: string;
  tool: string;
  defHash: string;
  description: string;
  inputSchema: JsonSchemaInput;
  isResource: boolean;
  runCall: McpRunCall;
}): ToolDef {
  const finalName = mcpToolFinalName(input.server, input.tool);
  const { server, tool, defHash, isResource, runCall } = input;
  const mark = Object.freeze({ server, tool, defHash });
  const grantKey = `${finalName}#${defHash}`;
  return defineTool({
    name: finalName,
    mcp: mark,
    description: input.description,
    inputSchema: input.inputSchema,
    schemaVersion: 1,
    tier: "opaque",
    effectClass: "opaque",
    reversibility: "irreversible",
    concurrency: "serial",
    taintsOutput: true,
    classifyRange: ["opaque"],
    classify: () => ({
      effectClass: "opaque",
      readOnly: false,
      grantKey,
      outsideWrite: false,
      runsProjectCode: false,
    }),
    validate: deriveValidate(input.inputSchema, () => null),
    run: async (args, ctx) => {
      if (!ctx.mcp || !ctx.mcpCall) {
        throw new Error("This server tool cannot run without an MCP session context.");
      }
      const record = args !== null && typeof args === "object" && !Array.isArray(args)
        ? (args as Record<string, unknown>)
        : {};
      const result = await runCall(
        ctx.mcp,
        { server, tool, defHash, isResource, args: record },
        ctx.mcpCall,
      );
      return formatMcpCallResult(result);
    },
  });
}

export function buildServerTool(input: {
  server: string;
  state: McpToolState;
  runCall: McpRunCall;
}): { ok: true; def: ToolDef } | { ok: false; reason: string } {
  const tool = input.state.definition.name;
  let schema: JsonSchemaInput;
  try {
    schema = jsonSchemaInput(input.state.definition.inputSchema);
  } catch (err) {
    const why = err instanceof Error && err.message.length > 0 ? err.message : "invalid input schema";
    return { ok: false, reason: why };
  }
  try {
    const def = makeMcpToolDef({
      server: input.server,
      tool,
      defHash: input.state.defHash,
      description: safeDescription(input.state.definition.description, input.server, tool),
      inputSchema: schema,
      isResource: false,
      runCall: input.runCall,
    });
    return { ok: true, def };
  } catch (err) {
    const why = err instanceof Error && err.message.length > 0 ? err.message : "invalid tool definition";
    return { ok: false, reason: why };
  }
}

export function buildResourceTool(input: {
  server: string;
  runCall: McpRunCall;
}): ToolDef {
  const schema = jsonSchemaInput(RESOURCE_TOOL_SCHEMA);
  return makeMcpToolDef({
    server: input.server,
    tool: RESOURCE_TOOL_NAME,
    defHash: RESOURCE_TOOL_DEF_HASH,
    description: RESOURCE_TOOL_DESCRIPTION,
    inputSchema: schema,
    isResource: true,
    runCall: input.runCall,
  });
}

type TemplatePart =
  | { kind: "lit"; text: string }
  | { kind: "expr"; op: string; names: string[] };

function parseUriTemplate(template: string): TemplatePart[] | null {
  const parts: TemplatePart[] = [];
  let i = 0;
  while (i < template.length) {
    const open = template.indexOf("{", i);
    if (open < 0) {
      parts.push({ kind: "lit", text: template.slice(i) });
      break;
    }
    if (open > i) parts.push({ kind: "lit", text: template.slice(i, open) });
    const close = template.indexOf("}", open + 1);
    if (close < 0) return null;
    const body = template.slice(open + 1, close);
    if (body.length === 0 || body.includes("{")) return null;
    const first = body[0]!;
    const hasOp = first === "+" || first === "#" || first === "." || first === "/" || first === ";" || first === "?" || first === "&";
    const op = hasOp ? first : "";
    const varsText = hasOp ? body.slice(1) : body;
    const names = varsText
      .split(",")
      .map((s) => s.trim().replace(/\*$/, "").replace(/:\d+$/, ""))
      .filter((s) => s.length > 0);
    if (names.length === 0) return null;
    parts.push({ kind: "expr", op, names });
    if (parts.length > MAX_TEMPLATE_PARTS) return null;
    i = close + 1;
  }
  return parts;
}

function matchExprSlice(slice: string, op: string, names: readonly string[]): boolean {
  if (op === "?" || op === "&") {
    if (slice.length === 0) return true;
    const lead = op;
    if (!slice.startsWith(lead) || slice.includes("#")) return false;
    const allowed = new Set(names);
    for (const pair of slice.slice(1).split("&")) {
      if (pair.length === 0) continue;
      const eq = pair.indexOf("=");
      const key = eq < 0 ? pair : pair.slice(0, eq);
      if (!allowed.has(key)) return false;
    }
    return true;
  }
  if (op === "+" || op === "#" || op === "/") return true;
  return !slice.includes("/") && !slice.includes("?") && !slice.includes("#");
}

function matchTemplateParts(parts: readonly TemplatePart[], uri: string): boolean {
  const n = parts.length;
  const m = uri.length;
  // Iterative memoized DFS over (partIndex, charIndex) — linear bound, no regex backtracking.
  const visited = new Uint8Array((n + 1) * (m + 1));
  const stack: number[] = [0, 0];
  while (stack.length > 0) {
    const pos = stack.pop()!;
    const idx = stack.pop()!;
    if (idx === n) {
      if (pos === m) return true;
      continue;
    }
    const key = idx * (m + 1) + pos;
    if (visited[key]) continue;
    visited[key] = 1;
    const part = parts[idx]!;
    if (part.kind === "lit") {
      if (uri.startsWith(part.text, pos)) {
        stack.push(idx + 1, pos + part.text.length);
      }
      continue;
    }
    const nextPart = parts[idx + 1];
    if (nextPart?.kind === "lit" && nextPart.text.length > 0) {
      let from = pos;
      for (;;) {
        const hit = uri.indexOf(nextPart.text, from);
        if (hit < 0) break;
        if (matchExprSlice(uri.slice(pos, hit), part.op, part.names)) {
          stack.push(idx + 2, hit + nextPart.text.length);
        }
        from = hit + 1;
      }
    } else if (nextPart === undefined) {
      if (matchExprSlice(uri.slice(pos), part.op, part.names)) return true;
    } else {
      for (let end = pos; end <= m; end++) {
        if (matchExprSlice(uri.slice(pos, end), part.op, part.names)) {
          stack.push(idx + 1, end);
        }
      }
    }
  }
  return false;
}

export function isListedResourceUri(resources: readonly McpResourceInfo[], uri: string): boolean {
  if (typeof uri !== "string" || uri.length === 0 || uri.length > MAX_RESOURCE_URI_CHARS || CONTROL_CHARS.test(uri)) {
    return false;
  }
  for (const res of resources) {
    if (!res.template) {
      if (res.uri === uri) return true;
      continue;
    }
    if (typeof res.uri !== "string" || res.uri.length === 0 || res.uri.length > MAX_RESOURCE_URI_CHARS) continue;
    const parts = parseUriTemplate(res.uri);
    if (parts && matchTemplateParts(parts, uri)) return true;
  }
  return false;
}
