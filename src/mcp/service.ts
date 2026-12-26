import { estimateTokens } from "../context/measure.ts";
import type { OutsideApprovals } from "../outside/approvals.ts";
import type { OutsideLauncher } from "../outside/launch.ts";
import { defaultCatalog } from "../tools/catalog.ts";
import type { ToolDef } from "../tools/contracts.ts";
import { TOOLSETS } from "../tools/toolsets.ts";
import type { AllowedTools } from "./allowed.ts";
import { prepareArguments } from "./arguments.ts";
import { openMcpClient, type OpenMcpClientLimits } from "./client.ts";
import { searchTools } from "./search.ts";
import {
  buildResourceTool,
  buildServerTool,
  cleanMcpGuide,
  isListedResourceUri,
  isPlainObject,
  mcpToolFinalName,
  nearestMcpToolNames,
  RESOURCE_TOOL_NAME,
  RESOURCE_TOOL_SCHEMA,
  runWithLimit,
  shortMcpError,
  splitMcpToolName,
  type McpToolExecution,
} from "./server-tool.ts";
import {
  MCP_CALL_TOOL,
  MCP_SEARCH_TOOL,
  type McpCallContext,
  type McpCallResult,
  type McpClient,
  type McpConfig,
  type McpDefinitionStore,
  type McpRemembered,
  type McpRewrite,
  type McpServerEntry,
  type McpSet,
  type McpToolState,
} from "./types.ts";

export const MAX_SHOWN_IN_FULL_TOKENS = 10_000;
export const MAX_PROMPT_SERVERS_TOKENS = 500;
export const MAX_GUIDE_DISPLAY_CHARS = 4_000;
export const MAX_CONCURRENT_STARTS = 4;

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
}

export interface McpService extends McpSet {
  resetShownGuides(sessionId: string): void;
  mcpAllowed(tool: string, defHash: string): boolean;
  warnings(): string[];
}

type ApprovalState = { approved: true; hash: string } | { approved: false; hash: null };

function toolTokens(def: ToolDef): number {
  return estimateTokens(JSON.stringify({ name: def.name, description: def.description, inputSchema: def.inputSchema.rawJsonSchema ?? {} }));
}

function hasResourceCollision(remembered: McpRemembered): boolean {
  return remembered.resources.length > 0 && remembered.tools.some((t) => t.definition.name === RESOURCE_TOOL_NAME);
}

export function createMcpSet(opts: CreateMcpSetOptions): McpService {
  const { config, projectRoot, approvals, launcher, store, allowed, clientLimits } = opts;
  const entries = new Map<string, McpServerEntry>();
  for (const entry of config.servers) entries.set(entry.item.name, entry);

  const approvalCache = new Map<string, ApprovalState>();
  const rememberedCache = new Map<string, McpRemembered | undefined>();
  const toolDefCache = new Map<string, ToolDef>();
  const resourceDefCache = new Map<string, ToolDef>();
  const clients = new Map<string, McpClient>();
  const clientHashes = new Map<string, string>();
  const starting = new Map<string, Promise<{ client: McpClient; itemHash: string }>>();
  const shownGuides = new Map<string, Set<string>>();
  const schemaWarnings = new Set<string>();
  let shownWarnings: string[] = [];
  let serviceClosed = false;
  let cachedBuiltins: Set<string> | undefined;

  const clientKey = (sessionId: string, server: string): string => `${sessionId}\0${server}`;
  const rememberedKey = (server: string, itemHash: string): string => `${server}\0${itemHash}`;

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

  const stopServerClients = async (server: string): Promise<void> => {
    const suffix = `\0${server}`;
    const toClose: McpClient[] = [];
    for (const [key, client] of clients) {
      if (!key.endsWith(suffix)) continue;
      clients.delete(key);
      clientHashes.delete(key);
      toClose.push(client);
    }
    await Promise.allSettled(toClose.map((c) => c.close()));
  };

  const stopListening = approvals.onRemoved((kind, name) => {
    if (kind !== "mcp-server") return;
    approvalCache.delete(name);
    void stopServerClients(name);
  });

  const refreshApproval = (entry: McpServerEntry, root = projectRoot): string | null => {
    try {
      const hash = launcher.approvedNow(entry.item, root).hash;
      approvalCache.set(entry.item.name, { approved: true, hash });
      return hash;
    } catch {
      approvalCache.set(entry.item.name, { approved: false, hash: null });
      return null;
    }
  };

  const cachedApproval = (entry: McpServerEntry): string | null => {
    const hit = approvalCache.get(entry.item.name);
    if (hit !== undefined) return hit.hash;
    return refreshApproval(entry);
  };

  const loadRemembered = (server: string, itemHash: string, fresh = false): McpRemembered | undefined => {
    const key = rememberedKey(server, itemHash);
    if (!fresh && rememberedCache.has(key)) return rememberedCache.get(key);
    const val = store.get(server, itemHash);
    rememberedCache.set(key, val);
    return val;
  };

  const setRemembered = (server: string, itemHash: string, val: McpRemembered): McpRemembered => {
    rememberedCache.set(rememberedKey(server, itemHash), val);
    return val;
  };

  const liveClientFor = (sessionId: string, server: string): { client: McpClient; itemHash: string } | null => {
    const key = clientKey(sessionId, server);
    const client = clients.get(key);
    if (!client) return null;
    if (client.closed) {
      clients.delete(key);
      clientHashes.delete(key);
      return null;
    }
    return { client, itemHash: clientHashes.get(key) ?? "" };
  };

  const applyCheck = async (server: string, itemHash: string, remembered: McpRemembered, callCtx: McpCallContext): Promise<McpRemembered> => {
    if (!callCtx.check) return remembered;
    const toCheck = remembered.tools.filter((t) => t.status === "unchecked" || (t.status === "on" && !t.textChecked));
    if (toCheck.length === 0) return remembered;
    let verdicts: ReadonlyMap<string, { verdict: string; why: string }>;
    try {
      verdicts = await callCtx.check({ server, tools: toCheck }, callCtx.signal);
    } catch {
      return remembered;
    }
    let changed = false;
    for (const tool of toCheck) {
      const name = tool.definition.name;
      const result = verdicts.get(name);
      if (!result || result.verdict === "unanswered") continue;
      if (tool.status === "on") {
        if (result.verdict === "clean") {
          changed = store.markTextChecked(server, itemHash, name, tool.defHash) || changed;
        } else {
          changed = store.setStatus(server, itemHash, name, tool.defHash, "off", result.why || "flagged by check") || changed;
        }
      } else if (result.verdict === "clean") {
        if (callCtx.acceptClean) {
          store.markTextChecked(server, itemHash, name, tool.defHash);
          changed = store.setStatus(server, itemHash, name, tool.defHash, "on") || changed;
        }
      } else {
        changed = store.setStatus(server, itemHash, name, tool.defHash, "off", result.why || "flagged by check") || changed;
      }
    }
    return changed ? (loadRemembered(server, itemHash, true) ?? remembered) : remembered;
  };

  const ensureClient = async (entry: McpServerEntry, callCtx: McpCallContext): Promise<{ client: McpClient; itemHash: string }> => {
    const server = entry.item.name;
    const key = clientKey(callCtx.sessionId, server);
    const live = liveClientFor(callCtx.sessionId, server);
    if (live) {
      const currentHash = refreshApproval(entry, callCtx.projectRoot);
      if (currentHash !== null && currentHash === live.itemHash) return live;
      clients.delete(key);
      clientHashes.delete(key);
      await live.client.close().catch(() => {});
      if (currentHash === null) throw new Error(`Server "${server}" needs approval: search with server set to its name.`);
    }
    const inflight = starting.get(key);
    if (inflight) return inflight;
    if (serviceClosed) throw new Error("Koichi is shutting down.");

    const startPromise = (async () => {
      const approved = refreshApproval(entry, callCtx.projectRoot);
      if (!approved) throw new Error(`Server "${server}" needs approval: search with server set to its name.`);
      const prior = loadRemembered(server, approved);
      const client = await openMcpClient({
        launcher,
        item: entry.item,
        sessionId: callCtx.sessionId,
        projectRoot: callCtx.projectRoot,
        ...(prior?.protocol === "legacy" ? { protocolHint: "legacy" as const } : {}),
        ...(callCtx.signal ? { signal: callCtx.signal } : {}),
        ...(clientLimits ? { limits: clientLimits } : {}),
      });
      if (serviceClosed) {
        await client.close().catch(() => {});
        throw new Error("Koichi is shutting down.");
      }
      clients.set(key, client);
      clientHashes.set(key, approved);
      return { client, itemHash: approved };
    })();

    starting.set(key, startPromise);
    try {
      return await startPromise;
    } finally {
      starting.delete(key);
    }
  };

  const listAndRemember = async (entry: McpServerEntry, callCtx: McpCallContext): Promise<McpRemembered> => {
    const { client, itemHash } = await ensureClient(entry, callCtx);
    const listing = await client.list(callCtx.signal);
    const remembered = setRemembered(entry.item.name, itemHash, store.remember(entry.item.name, itemHash, listing));
    return applyCheck(entry.item.name, itemHash, remembered, callCtx);
  };

  const assertResourceAllowed = (server: string, remembered: McpRemembered, uri: string): void => {
    if (hasResourceCollision(remembered)) {
      throw new Error(`Resources on "${server}" are unavailable because it has a tool named "${RESOURCE_TOOL_NAME}".`);
    }
    if (!isListedResourceUri(remembered.resources, uri)) {
      throw new Error("This resource URI was not listed by the server.");
    }
  };

  const runCall = async (_mcp: McpSet, exec: McpToolExecution, callCtx: McpCallContext): Promise<McpCallResult> => {
    const entry = entries.get(exec.server);
    if (!entry) throw new Error(`Server "${exec.server}" is not configured.`);
    let live = liveClientFor(callCtx.sessionId, exec.server);
    if (live) {
      const currentHash = refreshApproval(entry, callCtx.projectRoot);
      if (currentHash === null || currentHash !== live.itemHash) {
        const key = clientKey(callCtx.sessionId, exec.server);
        clients.delete(key);
        clientHashes.delete(key);
        await live.client.close().catch(() => {});
        if (currentHash === null) throw new Error(`Server "${exec.server}" needs approval: search with server set to its name.`);
        live = null;
      }
    }
    if (!live) {
      if (!callCtx.mayStart) throw new Error("Starting MCP servers is not allowed in this mode.");
      const started = await ensureClient(entry, callCtx);
      const listing = await started.client.list(callCtx.signal);
      let remembered = setRemembered(exec.server, started.itemHash, store.remember(exec.server, started.itemHash, listing));
      remembered = await applyCheck(exec.server, started.itemHash, remembered, callCtx);
      if (exec.isResource) {
        assertResourceAllowed(exec.server, remembered, String(exec.args["uri"] ?? ""));
      } else {
        const liveTool = remembered.tools.find((t) => t.definition.name === exec.tool);
        if (!liveTool || liveTool.defHash !== exec.defHash) {
          throw new Error("this tool changed since it was looked up; search for it again");
        }
        if (liveTool.status === "off") {
          throw new Error(`This tool is turned off: ${liveTool.reason ?? "turned off"}`);
        }
      }
      live = started;
    } else if (exec.isResource) {
      const remembered = loadRemembered(exec.server, live.itemHash);
      if (!remembered) throw new Error(`Resources on "${exec.server}" are not available yet; search first.`);
      assertResourceAllowed(exec.server, remembered, String(exec.args["uri"] ?? ""));
    }
    if (exec.isResource) return live.client.readResource(String(exec.args["uri"] ?? ""), callCtx.signal);
    return live.client.call(exec.tool, exec.args, callCtx.signal);
  };

  const buildCachedTool = (server: string, state: McpToolState): ToolDef | undefined => {
    const cacheKey = `${server}\0${state.definition.name}\0${state.defHash}`;
    const cached = toolDefCache.get(cacheKey);
    if (cached) return cached;
    const built = buildServerTool({ server, state, runCall });
    if (!built.ok) {
      schemaWarnings.add(`${mcpToolFinalName(server, state.definition.name)}: ${built.reason}`);
      return undefined;
    }
    toolDefCache.set(cacheKey, built.def);
    return built.def;
  };

  const buildCachedResourceTool = (server: string): ToolDef => {
    const cached = resourceDefCache.get(server);
    if (cached) return cached;
    const def = buildResourceTool({ server, runCall });
    resourceDefCache.set(server, def);
    return def;
  };

  const rememberedToolNames = (): string[] => {
    const names: string[] = [];
    for (const entry of config.servers) {
      const hash = cachedApproval(entry);
      const remembered = hash ? loadRemembered(entry.item.name, hash) : undefined;
      if (!remembered) continue;
      for (const state of remembered.tools) names.push(mcpToolFinalName(entry.item.name, state.definition.name));
      if (remembered.resources.length > 0 && !hasResourceCollision(remembered)) {
        names.push(mcpToolFinalName(entry.item.name, RESOURCE_TOOL_NAME));
      }
    }
    return names;
  };

  return {
    promptServers() {
      const visible = config.servers
        .filter((entry) => entry.item.layer === "user" || refreshApproval(entry) !== null)
        .map((entry) => (entry.purpose !== undefined ? { name: entry.item.name, purpose: entry.purpose } : { name: entry.item.name }));
      const lineCost = (item: { name: string; purpose?: string }): number =>
        estimateTokens(`- ${item.name}${item.purpose ? `: ${item.purpose}` : ""}\n`);
      const out: Array<{ name: string; purpose?: string }> = [];
      let used = 0;
      for (let i = 0; i < visible.length; i++) {
        const item = visible[i]!;
        const cost = lineCost(item);
        const remaining = visible.length - i;
        const cutReserve = remaining > 1 ? estimateTokens(`- and ${remaining} more: search to see them\n`) : 0;
        if (used + cost + cutReserve <= MAX_PROMPT_SERVERS_TOKENS) {
          out.push(item);
          used += cost;
          continue;
        }
        out.push({ name: `and ${remaining} more: search to see them` });
        break;
      }
      return out;
    },

    lookup(finalName) {
      const split = splitMcpToolName(finalName);
      const entry = split ? entries.get(split.server) : undefined;
      const hash = entry ? cachedApproval(entry) : null;
      const remembered = split && hash ? loadRemembered(split.server, hash) : undefined;
      if (!split || !remembered) return undefined;
      const found = remembered.tools.find((t) => t.definition.name === split.tool);
      if (found) return buildCachedTool(split.server, found);
      if (split.tool === RESOURCE_TOOL_NAME && remembered.resources.length > 0) return buildCachedResourceTool(split.server);
      return undefined;
    },

    shownInFull() {
      const builtins = getBuiltins();
      const warnings: string[] = [];
      const seenLower = new Map<string, string[]>();
      const valid: Array<{ name: string; def: ToolDef }> = [];
      for (const name of config.showInFull) {
        const split = splitMcpToolName(name);
        const entry = split ? entries.get(split.server) : undefined;
        const hash = entry ? cachedApproval(entry) : null;
        const remembered = split && hash ? loadRemembered(split.server, hash) : undefined;
        const state = split && remembered ? remembered.tools.find((t) => t.definition.name === split.tool) : undefined;
        if (!split || !state || state.status !== "on") continue;
        const lower = name.toLowerCase();
        if (builtins.has(lower)) {
          warnings.push(`${name}: clashes with a built-in tool, left out`);
          continue;
        }
        const def = buildCachedTool(split.server, state);
        if (!def) continue;
        let group = seenLower.get(lower);
        if (!group) seenLower.set(lower, (group = []));
        group.push(name);
        valid.push({ name, def });
      }
      const clashed = new Set<string>();
      for (const [lower, names] of seenLower) {
        if (names.length > 1) {
          clashed.add(lower);
          warnings.push(`${names.join(", ")}: tool names clash, neither shown in full`);
        }
      }
      const out: ToolDef[] = [];
      let used = 0;
      let overLimit = false;
      for (const { name, def } of valid) {
        if (clashed.has(name.toLowerCase())) continue;
        const cost = toolTokens(def);
        if (overLimit || used + cost > MAX_SHOWN_IN_FULL_TOKENS) {
          overLimit = true;
          warnings.push(`${name}: over the ${MAX_SHOWN_IN_FULL_TOKENS.toLocaleString("en-US")}-token limit for shown-in-full tools, search for it instead`);
          continue;
        }
        used += cost;
        out.push(def);
      }
      shownWarnings = warnings;
      return out;
    },

    warnings: () => [...shownWarnings, ...schemaWarnings],

    rewrite(rawArgs): McpRewrite {
      if (!isPlainObject(rawArgs)) return { ok: false, message: "mcp_call arguments must be an object. Search with mcp_search first." };
      const tool = rawArgs["tool"];
      if (typeof tool !== "string" || tool.trim().length === 0) return { ok: false, message: "Missing tool name. Search with mcp_search first." };
      if (getBuiltins().has(tool.toLowerCase())) {
        return { ok: false, message: `"${tool}" is a built-in tool, not a server tool. Call it directly.` };
      }
      const args = rawArgs["arguments"] === undefined ? {} : rawArgs["arguments"];
      if (!isPlainObject(args)) return { ok: false, message: "arguments must be an object." };
      const split = splitMcpToolName(tool);
      if (split) {
        const entry = entries.get(split.server);
        const hash = entry ? cachedApproval(entry) : null;
        const remembered = entry && hash ? loadRemembered(split.server, hash) : undefined;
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
      const nearest = nearestMcpToolNames(tool, rememberedToolNames());
      return {
        ok: false,
        message: nearest.length > 0
          ? `Unknown tool "${tool}". Closest tools: ${nearest.join(", ")}. Search with mcp_search first.`
          : `Unknown tool "${tool}". Search with mcp_search first.`,
      };
    },

    async search(args, callCtx) {
      const serverFilter = typeof args?.server === "string" && args.server.trim().length > 0 ? args.server.trim() : undefined;
      const notes: string[] = [];
      const rememberedList: McpRemembered[] = [];
      if (serverFilter !== undefined) {
        const entry = entries.get(serverFilter);
        if (!entry) {
          const known = config.servers.filter((s) => s.item.layer === "user" || refreshApproval(s, callCtx.projectRoot) !== null).map((s) => s.item.name);
          const safe = shortMcpError(serverFilter);
          return known.length > 0 ? `Unknown server "${safe}". Available servers: ${known.join(", ")}.` : `Unknown server "${safe}".`;
        }
        const hash = refreshApproval(entry, callCtx.projectRoot);
        if (!hash) return `Server "${entry.item.name}" needs approval: search with server set to its name.`;
        let remembered = loadRemembered(entry.item.name, hash, true);
        if (!remembered) {
          if (!callCtx.mayStart) return `Server "${entry.item.name}" has not been listed yet and cannot be looked up in this mode.`;
          try {
            remembered = await listAndRemember(entry, callCtx);
          } catch (err) {
            return `Could not list server "${entry.item.name}": ${shortMcpError(err)}`;
          }
        } else if (callCtx.check) {
          remembered = await applyCheck(entry.item.name, hash, remembered, callCtx);
        }
        rememberedList.push(remembered);
      } else {
        const toStart: McpServerEntry[] = [];
        for (const entry of config.servers) {
          const hash = refreshApproval(entry, callCtx.projectRoot);
          if (!hash) {
            notes.push(`- ${entry.item.name}: needs approval: search with server set to its name`);
            continue;
          }
          const remembered = loadRemembered(entry.item.name, hash, true);
          if (remembered) rememberedList.push(callCtx.check ? await applyCheck(entry.item.name, hash, remembered, callCtx) : remembered);
          else if (callCtx.mayStart) toStart.push(entry);
          else notes.push(`- ${entry.item.name}: cannot be looked up in this mode`);
        }
        await runWithLimit(toStart, MAX_CONCURRENT_STARTS, async (entry) => {
          try {
            rememberedList.push(await listAndRemember(entry, callCtx));
          } catch (err) {
            notes.push(`- ${entry.item.name}: could not be listed (${shortMcpError(err)})`);
          }
        });
      }
      const parts = [searchTools(rememberedList, { query: args?.query, server: serverFilter })];
      if (rememberedList.some((r) => r.tools.some((t) => t.status === "on" && !t.textChecked))) {
        parts.push("Note: some tools have not had their text checked yet.");
      }
      for (const r of rememberedList) {
        if (hasResourceCollision(r)) parts.push(`Note: resources on "${r.server}" are unavailable because it has a tool named "${RESOURCE_TOOL_NAME}".`);
      }
      if (notes.length > 0) parts.push(notes.join("\n"));
      let shown = shownGuides.get(callCtx.sessionId);
      for (const r of [...rememberedList].sort((a, b) => (a.server < b.server ? -1 : a.server > b.server ? 1 : 0))) {
        if (!r.guide || r.guide.trim().length === 0) continue;
        if (!shown) shownGuides.set(callCtx.sessionId, (shown = new Set()));
        if (shown.has(r.server)) continue;
        shown.add(r.server);
        parts.push(`Guide from server "${r.server}" (untrusted text written by the server):\n${cleanMcpGuide(r.guide, MAX_GUIDE_DISPLAY_CHARS)}`);
      }
      return parts.join("\n\n");
    },

    toolState(finalName) {
      const split = splitMcpToolName(finalName);
      const entry = split ? entries.get(split.server) : undefined;
      const hash = entry ? cachedApproval(entry) : null;
      const remembered = split && hash ? loadRemembered(split.server, hash) : undefined;
      const state = split && remembered ? remembered.tools.find((t) => t.definition.name === split.tool) : undefined;
      return split && state ? { server: split.server, state } : undefined;
    },

    accept(finalName, defHash) {
      const split = splitMcpToolName(finalName);
      const entry = split ? entries.get(split.server) : undefined;
      const hash = entry ? refreshApproval(entry) : null;
      if (!split || !hash) return false;
      const ok = store.setStatus(split.server, hash, split.tool, defHash, "on");
      if (ok) loadRemembered(split.server, hash, true);
      return ok;
    },

    itemNeedingApproval(tool, args) {
      if (tool === MCP_SEARCH_TOOL) {
        if (!isPlainObject(args) || typeof args["server"] !== "string" || args["server"].length === 0) return undefined;
        const entry = entries.get(args["server"]);
        return entry && refreshApproval(entry) === null ? entry.item : undefined;
      }
      if (tool === MCP_CALL_TOOL) return undefined;
      const split = splitMcpToolName(tool);
      const entry = split ? entries.get(split.server) : undefined;
      return entry && refreshApproval(entry) === null ? entry.item : undefined;
    },

    items: () => config.servers.map((entry) => entry.item),
    resetShownGuides: (sessionId) => { shownGuides.delete(sessionId); },
    mcpAllowed: (tool, defHash) => allowed.isAllowed(tool, defHash),

    async stopSession(sessionId) {
      shownGuides.delete(sessionId);
      const prefix = `${sessionId}\0`;
      await Promise.all([...starting].filter(([k]) => k.startsWith(prefix)).map(([, p]) => p.catch(() => {})));
      const toClose: McpClient[] = [];
      for (const [key, client] of clients) {
        if (!key.startsWith(prefix)) continue;
        clients.delete(key);
        clientHashes.delete(key);
        toClose.push(client);
      }
      await Promise.allSettled(toClose.map((c) => c.close()));
      await launcher.stopSession(sessionId);
    },

    async close() {
      serviceClosed = true;
      stopListening();
      await Promise.allSettled([...starting.values()]);
      const toClose = [...clients.values()];
      clients.clear();
      clientHashes.clear();
      await Promise.allSettled(toClose.map((c) => c.close()));
      await launcher.close();
    },
  };
}
