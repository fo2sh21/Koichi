import { registerMcpConfigSecrets, registerMcpEntrySecrets } from "../config/mcp.ts";
import { escapeMarkers } from "../context/markers.ts";
import { BYTES_PER_TOKEN, estimateTokens } from "../context/measure.ts";
import type { OutsideApprovals } from "../outside/approvals.ts";
import type { OutsideItem } from "../outside/item.ts";
import type { OutsideLauncher } from "../outside/launch.ts";
import { defaultCatalog } from "../tools/catalog.ts";
import type { ToolDef } from "../tools/contracts.ts";
import { wireSchema } from "../tools/registry.ts";
import { TOOLSETS } from "../tools/toolsets.ts";
import type { AllowedTools } from "./allowed.ts";
import { prepareArguments } from "./arguments.ts";
import type { OpenMcpClientLimits } from "./client.ts";
import { acceptMcpToolByPerson } from "./definitions.ts";
import { createMcpConnections, type McpConnections } from "./connections.ts";
import type { CheckedFetch, McpLogin } from "./link.ts";
import { createMcpWiring } from "./wiring.ts";
import {
  buildResourceTool,
  buildServerTool,
  cleanMcpToolName,
  isPlainObject,
  mcpToolFinalName,
  nearestMcpToolNames,
  RESOURCE_TOOL_NAME,
  RESOURCE_TOOL_SCHEMA,
  splitMcpToolName,
  type McpToolExecution,
} from "./server-tool.ts";
import {
  hasResourceCollision,
  MAX_CONCURRENT_STARTS,
  MAX_GUIDE_DISPLAY_CHARS,
  mcpCheckWarnings,
  mcpLoginWarnings,
  runMcpCall,
  searchMcpServers,
  type McpServerCheck,
} from "./service-ops.ts";
import {
  MCP_CALL_TOOL,
  MCP_SEARCH_TOOL,
  type McpCallContext,
  type McpConfig,
  type McpDefinitionStore,
  type McpRemembered,
  type McpRewrite,
  type McpServerEntry,
  type McpSet,
  type McpToolState,
} from "./types.ts";

export { MAX_CONCURRENT_STARTS, MAX_GUIDE_DISPLAY_CHARS };
export const MAX_SHOWN_IN_FULL_TOKENS = 10_000;
export const MAX_PROMPT_SERVERS_TOKENS = 500;

export interface CreateMcpSetOptions {
  config: McpConfig;
  stateDir: string;
  projectRoot: string;
  approvals: OutsideApprovals;
  launcher: OutsideLauncher;
  store: McpDefinitionStore;
  allowed: AllowedTools;
  now?: () => Date;
  clientLimits?: OpenMcpClientLimits;
  builtinNames?: Iterable<string>;
  fetchFor?: (item: OutsideItem) => CheckedFetch;
  loginFor?: (entry: McpServerEntry) => McpLogin | undefined;
  env?: Readonly<Record<string, string | undefined>>;
  checkServer?: McpServerCheck;
}

export interface ShownInFullTool {
  name: string;
  def: ToolDef;
}

export interface McpService extends McpSet {
  resetShownGuides(sessionId: string): void;
  mcpAllowed(tool: string, defHash: string): boolean;
  warnings(): string[];
  rereadApproval(): void;
  rememberedOnToolsForFullDisplay(): ShownInFullTool[] | undefined;
}

function toolWireJson(def: ToolDef): string {
  return JSON.stringify({ type: "function", function: { name: def.name, description: def.description, parameters: wireSchema(def) } });
}

export function toolTokens(def: ToolDef): number {
  return estimateTokens(toolWireJson(def));
}

/** Keeps shown-in-full tools within the shared limit as one JSON array, brackets and commas included. */
export function limitShownInFullTools(
  candidates: readonly { name: string; def: ToolDef }[],
  skip: (name: string) => boolean,
  warnings: string[],
): ToolDef[] {
  const out: ToolDef[] = [];
  let usedBytes = 2;
  let overLimit = false;
  for (const { name, def } of candidates) {
    if (skip(name)) continue;
    const wire = toolWireJson(def);
    const nextBytes = usedBytes + (out.length > 0 ? 1 : 0) + Buffer.byteLength(wire, "utf8");
    if (overLimit || Math.ceil(nextBytes / BYTES_PER_TOKEN) > MAX_SHOWN_IN_FULL_TOKENS) {
      overLimit = true;
      warnings.push(`${name}: over the ${MAX_SHOWN_IN_FULL_TOKENS.toLocaleString("en-US")}-token limit for shown-in-full tools, search for it instead`);
      continue;
    }
    usedBytes = nextBytes;
    out.push(def);
  }
  return out;
}

function shownInFullArrayFits(defs: readonly ToolDef[]): boolean {
  let bytes = 2;
  for (let i = 0; i < defs.length; i++) {
    bytes += (i > 0 ? 1 : 0) + Buffer.byteLength(toolWireJson(defs[i]!), "utf8");
  }
  return Math.ceil(bytes / BYTES_PER_TOKEN) <= MAX_SHOWN_IN_FULL_TOKENS;
}

export function finishShownInFullTools(candidates: readonly ShownInFullTool[], warnings: string[]): ToolDef[] {
  const seenLower = new Map<string, string[]>();
  for (const { name } of candidates) {
    const lower = name.toLowerCase();
    let group = seenLower.get(lower);
    if (!group) seenLower.set(lower, (group = []));
    group.push(name);
  }
  const clashed = new Set<string>();
  for (const [lower, names] of seenLower) {
    if (names.length > 1) {
      clashed.add(lower);
      warnings.push(`${names.join(", ")}: tool names clash, neither shown in full`);
    }
  }
  return limitShownInFullTools(candidates, (name) => clashed.has(name.toLowerCase()), warnings);
}

/** All candidates together when they fit the limit, otherwise undefined so only the listed names show. */
export function automaticShownInFullTools(
  candidates: readonly ShownInFullTool[],
  builtins: ReadonlySet<string>,
  warnings: string[],
): ToolDef[] | undefined {
  const kept: ShownInFullTool[] = [];
  const clashWarnings: string[] = [];
  for (const candidate of candidates) {
    if (builtins.has(candidate.name.toLowerCase())) {
      clashWarnings.push(`${candidate.name}: clashes with a built-in tool, left out`);
      continue;
    }
    kept.push(candidate);
  }
  const seenLower = new Map<string, string[]>();
  for (const { name } of kept) {
    const lower = name.toLowerCase();
    let group = seenLower.get(lower);
    if (!group) seenLower.set(lower, (group = []));
    group.push(name);
  }
  const clashed = new Set<string>();
  for (const [lower, names] of seenLower) {
    if (names.length > 1) {
      clashed.add(lower);
      clashWarnings.push(`${names.join(", ")}: tool names clash, neither shown in full`);
    }
  }
  const usable = kept.filter((c) => !clashed.has(c.name.toLowerCase()));
  if (!shownInFullArrayFits(usable.map((c) => c.def))) return undefined;
  warnings.push(...clashWarnings);
  return finishShownInFullTools(usable, warnings);
}

const SERVER_SECTION_HEADER = [
  "## External tool servers",
  "External tool servers are available. Search first with mcp_search to find a tool and its arguments, then call it with mcp_call.",
].join("\n");

function promptServerLine(item: { name: string; purpose?: string }): string {
  const clean = (s: string) => escapeMarkers(s.replace(/[\r\n]+/g, " ").trim());
  return item.purpose ? `- ${clean(item.name)}: ${clean(item.purpose)}` : `- ${clean(item.name)}`;
}

/** Fits the server list and its overflow line together with the rendered section header under the token limit. */
export function limitPromptServers(visible: readonly { name: string; purpose?: string }[]): Array<{ name: string; purpose?: string }> {
  const out: Array<{ name: string; purpose?: string }> = [];
  let used = estimateTokens(`${SERVER_SECTION_HEADER}\n`);
  for (let i = 0; i < visible.length; i++) {
    const item = visible[i]!;
    const remaining = visible.length - i;
    const overflow = { name: `and ${remaining} more: search to see them` };
    const cost = estimateTokens(`${promptServerLine(item)}\n`);
    const cutReserve = estimateTokens(`${promptServerLine(overflow)}\n`);
    if (used + cost + cutReserve <= MAX_PROMPT_SERVERS_TOKENS) {
      out.push(item);
      used += cost;
      continue;
    }
    out.push(overflow);
    break;
  }
  return out;
}

export function createMcpSet(opts: CreateMcpSetOptions): McpService {
  const { config, stateDir, projectRoot, approvals, launcher, store, allowed, clientLimits } = opts;
  const entries = new Map<string, McpServerEntry>();
  for (const entry of config.servers) entries.set(entry.item.name, entry);

  const wiring = createMcpWiring({
    stateDir,
    ...(opts.fetchFor ? { fetchFor: opts.fetchFor } : {}),
    ...(opts.loginFor ? { loginFor: opts.loginFor } : {}),
    ...(opts.env ? { env: opts.env } : {}),
  });
  const source = opts.env ?? process.env;
  const baseConn = createMcpConnections({
    projectRoot,
    approvals,
    launcher,
    store,
    ...wiring,
    ...(clientLimits ? { clientLimits } : {}),
  });
  const registered = new WeakSet<McpServerEntry>();
  const teach = (entry: McpServerEntry, hash: string | null): string | null => {
    if (hash !== null && !registered.has(entry)) {
      registered.add(entry);
      registerMcpEntrySecrets(entry, source);
    }
    return hash;
  };
  const conn: McpConnections = {
    ...baseConn,
    refreshApproval: (entry, root, sessionId) => teach(entry, baseConn.refreshApproval(entry, root, sessionId)),
    cachedApproval: (entry) => teach(entry, baseConn.cachedApproval(entry)),
    ensureClient(entry, callCtx) {
      teach(entry, baseConn.refreshApproval(entry, callCtx.projectRoot, callCtx.sessionId));
      return baseConn.ensureClient(entry, callCtx);
    },
  };
  registerMcpConfigSecrets(config, source, (entry) => conn.refreshApproval(entry) !== null);
  const toolDefCache = new Map<string, ToolDef>();
  const resourceDefCache = new Map<string, ToolDef>();
  const shownGuides = new Map<string, Set<string>>();
  const schemaWarnings = new Set<string>();
  let shownWarnings: string[] = [];
  let cachedBuiltins: Set<string> | undefined;

  const getBuiltins = (): Set<string> => {
    if (cachedBuiltins) return cachedBuiltins;
    const names = new Set<string>([MCP_SEARCH_TOOL.toLowerCase(), MCP_CALL_TOOL.toLowerCase()]);
    if (opts.builtinNames) {
      for (const name of opts.builtinNames) names.add(name.toLowerCase());
    } else {
      for (const name of defaultCatalog().knownTools) names.add(name.toLowerCase());
      for (const set of Object.values(TOOLSETS)) for (const t of set.tools) names.add(t.name.toLowerCase());
    }
    cachedBuiltins = names;
    return names;
  };

  const runCall = (_mcp: McpSet, exec: McpToolExecution, callCtx: McpCallContext) =>
    runMcpCall(entries, store, conn, exec, callCtx, opts.checkServer);

  const buildTool = (server: string, state: McpToolState, warn: boolean): ToolDef | undefined => {
    const cacheKey = `${server}\0${state.definition.name}\0${state.defHash}`;
    const cached = toolDefCache.get(cacheKey);
    if (cached) return cached;
    const built = buildServerTool({ server, state, runCall, ...(entries.get(server)?.item.run.type === "http" ? { http: true } : {}) });
    if (!built.ok) {
      if (warn) schemaWarnings.add(`${mcpToolFinalName(server, state.definition.name)}: ${built.reason}`);
      return undefined;
    }
    toolDefCache.set(cacheKey, built.def);
    return built.def;
  };

  const buildCachedTool = (server: string, state: McpToolState): ToolDef | undefined => buildTool(server, state, true);

  const buildCachedResourceTool = (server: string): ToolDef => {
    const cached = resourceDefCache.get(server);
    if (cached) return cached;
    const def = buildResourceTool({ server, runCall, ...(entries.get(server)?.item.run.type === "http" ? { http: true } : {}) });
    resourceDefCache.set(server, def);
    return def;
  };

  const rememberedToolNames = (): string[] => {
    const names: string[] = [];
    for (const entry of config.servers) {
      const hash = conn.cachedApproval(entry);
      const remembered = hash ? conn.loadRemembered(entry.item.name, hash) : undefined;
      if (!remembered) continue;
      for (const state of remembered.tools) names.push(mcpToolFinalName(entry.item.name, state.definition.name));
      if (remembered.resources.length > 0 && !hasResourceCollision(remembered)) {
        names.push(mcpToolFinalName(entry.item.name, RESOURCE_TOOL_NAME));
      }
    }
    return names;
  };

  const rememberedOnToolsForFullDisplay = (): ShownInFullTool[] | undefined => {
    const known: Array<{ server: string; remembered: McpRemembered }> = [];
    for (const entry of config.servers) {
      const hash = conn.cachedApproval(entry);
      if (!hash) continue;
      const remembered = conn.loadRemembered(entry.item.name, hash);
      if (!remembered) return undefined;
      known.push({ server: entry.item.name, remembered });
    }
    const out: ShownInFullTool[] = [];
    for (const { server, remembered } of known) {
      for (const state of remembered.tools) {
        if (state.status !== "on") continue;
        const def = buildTool(server, state, true);
        if (def) out.push({ name: mcpToolFinalName(server, state.definition.name), def });
      }
    }
    return out;
  };

  return {
    promptServers() {
      const visible = config.servers
        .filter((entry) => entry.item.layer === "user" || conn.refreshApproval(entry) !== null)
        .map((entry) => (entry.purpose !== undefined ? { name: entry.item.name, purpose: entry.purpose } : { name: entry.item.name }));
      return limitPromptServers(visible);
    },

    lookup(finalName) {
      const split = splitMcpToolName(finalName);
      const entry = split ? entries.get(split.server) : undefined;
      const hash = entry ? conn.cachedApproval(entry) : null;
      const remembered = split && hash ? conn.loadRemembered(split.server, hash) : undefined;
      if (!split || !remembered) return undefined;
      const found = remembered.tools.find((t) => t.definition.name === split.tool);
      if (found) return buildCachedTool(split.server, found);
      if (split.tool === RESOURCE_TOOL_NAME && remembered.resources.length > 0) return buildCachedResourceTool(split.server);
      return undefined;
    },

    rememberedOnToolsForFullDisplay,

    shownInFull() {
      const builtins = getBuiltins();
      const autoCandidates = rememberedOnToolsForFullDisplay();
      if (autoCandidates) {
        const autoWarnings: string[] = [];
        const auto = automaticShownInFullTools(autoCandidates, builtins, autoWarnings);
        if (auto) {
          shownWarnings = autoWarnings;
          return auto;
        }
      }
      const warnings: string[] = [];
      const valid: ShownInFullTool[] = [];
      for (const name of config.showInFull) {
        const split = splitMcpToolName(name);
        const entry = split ? entries.get(split.server) : undefined;
        const hash = entry ? conn.cachedApproval(entry) : null;
        const remembered = split && hash ? conn.loadRemembered(split.server, hash) : undefined;
        const state = split && remembered ? remembered.tools.find((t) => t.definition.name === split.tool) : undefined;
        if (!split || !state || state.status !== "on") continue;
        const lower = name.toLowerCase();
        if (builtins.has(lower)) {
          warnings.push(`${name}: clashes with a built-in tool, left out`);
          continue;
        }
        const def = buildCachedTool(split.server, state);
        if (!def) continue;
        valid.push({ name, def });
      }
      const out = finishShownInFullTools(valid, warnings);
      shownWarnings = warnings;
      return out;
    },

    warnings: () => [...shownWarnings, ...schemaWarnings, ...mcpCheckWarnings(conn), ...mcpLoginWarnings(conn)],

    rewrite(rawArgs): McpRewrite {
      if (!isPlainObject(rawArgs)) return { ok: false, message: "mcp_call arguments must be an object. Search with mcp_search first." };
      const tool = rawArgs["tool"];
      if (typeof tool !== "string" || tool.trim().length === 0) return { ok: false, message: "Missing tool name. Search with mcp_search first." };
      const safeTool = cleanMcpToolName(tool);
      if (getBuiltins().has(tool.toLowerCase())) {
        return { ok: false, message: `"${safeTool}" is a built-in tool, not a server tool. Call it directly.` };
      }
      const args = rawArgs["arguments"] === undefined ? {} : rawArgs["arguments"];
      if (!isPlainObject(args)) return { ok: false, message: "arguments must be an object." };
      const split = splitMcpToolName(tool);
      if (split) {
        const entry = entries.get(split.server);
        const hash = entry ? conn.cachedApproval(entry) : null;
        const remembered = entry && hash ? conn.loadRemembered(split.server, hash) : undefined;
        const state = remembered?.tools.find((t) => t.definition.name === split.tool);
        if (state) {
          const prepared = prepareArguments(state.definition, args);
          return prepared.ok ? { ok: true, tool, args: prepared.args } : prepared;
        }
        if (remembered && split.tool === RESOURCE_TOOL_NAME && remembered.resources.length > 0 && !hasResourceCollision(remembered)) {
          const prepared = prepareArguments({ name: RESOURCE_TOOL_NAME, inputSchema: RESOURCE_TOOL_SCHEMA }, args);
          return prepared.ok ? { ok: true, tool, args: prepared.args } : prepared;
        }
      }
      const nearest = nearestMcpToolNames(tool, rememberedToolNames()).map(cleanMcpToolName);
      return {
        ok: false,
        message: nearest.length > 0
          ? `Unknown tool "${safeTool}". Closest tools: ${nearest.join(", ")}. Search with mcp_search first.`
          : `Unknown tool "${safeTool}". Search with mcp_search first.`,
      };
    },

    search: (args, callCtx) =>
      searchMcpServers({
        config,
        entries,
        store,
        conn,
        shownGuides,
        args,
        callCtx,
        ...(opts.checkServer ? { checkServer: opts.checkServer } : {}),
      }),

    toolState(finalName) {
      const split = splitMcpToolName(finalName);
      const entry = split ? entries.get(split.server) : undefined;
      const hash = entry ? conn.cachedApproval(entry) : null;
      const remembered = split && hash ? conn.loadRemembered(split.server, hash) : undefined;
      const state = split && remembered ? remembered.tools.find((t) => t.definition.name === split.tool) : undefined;
      return split && state ? { server: split.server, state } : undefined;
    },

    accept(finalName, defHash) {
      const split = splitMcpToolName(finalName);
      const entry = split ? entries.get(split.server) : undefined;
      const hash = entry ? conn.refreshApproval(entry) : null;
      if (!split || !hash) return false;
      const ok = acceptMcpToolByPerson(store, split.server, hash, split.tool, defHash);
      if (ok) conn.loadRemembered(split.server, hash, true);
      return ok;
    },

    itemNeedingApproval(tool, args, sessionId) {
      if (tool === MCP_SEARCH_TOOL) {
        if (!isPlainObject(args) || typeof args["server"] !== "string" || args["server"].length === 0) return undefined;
        const entry = entries.get(args["server"]);
        return entry && conn.approvalNeeded(entry, projectRoot, sessionId) ? entry.item : undefined;
      }
      if (tool === MCP_CALL_TOOL) return undefined;
      const split = splitMcpToolName(tool);
      const entry = split ? entries.get(split.server) : undefined;
      return entry && conn.approvalNeeded(entry, projectRoot, sessionId) ? entry.item : undefined;
    },

    items: () => config.servers.map((entry) => entry.item),
    resetShownGuides: (sessionId) => { shownGuides.delete(sessionId); },
    mcpAllowed: (tool, defHash) => allowed.isAllowed(tool, defHash),

    rereadApproval() {
      for (const entry of entries.values()) conn.refreshApproval(entry, projectRoot);
    },

    async stopSession(sessionId) {
      shownGuides.delete(sessionId);
      await conn.stopSession(sessionId);
    },

    close: () => conn.close(),
  };
}
