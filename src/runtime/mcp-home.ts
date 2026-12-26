import { loadMcpServers } from "../config/mcp.ts";
import { estimateTokens } from "../context/measure.ts";
import { openAllowedTools, type AllowedTools } from "../mcp/allowed.ts";
import type { OpenMcpClientLimits } from "../mcp/client.ts";
import { openDefinitionStore } from "../mcp/definitions.ts";
import { isPlainObject, runWithLimit, shortMcpError, splitMcpToolName } from "../mcp/server-tool.ts";
import {
  createMcpSet,
  MAX_CONCURRENT_STARTS,
  MAX_PROMPT_SERVERS_TOKENS,
  MAX_SHOWN_IN_FULL_TOKENS,
  toolTokens,
  type McpService,
} from "../mcp/service.ts";
import {
  MCP_CALL_TOOL,
  MCP_SEARCH_TOOL,
  type McpConfig,
  type McpDefinitionStore,
  type McpServerEntry,
  type McpSet,
} from "../mcp/types.ts";
import { OutsideApprovals } from "../outside/approvals.ts";
import type { OutsideItem } from "../outside/item.ts";
import { OutsideLauncher } from "../outside/launch.ts";
import { defaultCatalog } from "../tools/catalog.ts";
import type { ToolDef } from "../tools/contracts.ts";
import { TOOLSETS } from "../tools/toolsets.ts";
import { cliUserConfigPath } from "./operator-setup.ts";

export interface OpenMcpSetOptions {
  stateDir: string;
  projectRoot: string;
  userPath?: string;
  approvals?: OutsideApprovals;
  store?: McpDefinitionStore;
  allowed?: AllowedTools;
  clientLimits?: OpenMcpClientLimits;
  warnings?: string[];
  onWarning?: (message: string) => void;
}

export interface SessionMcp extends McpService {
  readonly serverCount: number;
  sync(config: McpConfig): boolean;
  waitPendingCloses(): Promise<void>;
}

export function loadMcpConfigForProject(
  stateDir: string,
  projectRoot: string,
  opts?: { userPath?: string; warnings?: string[] },
): McpConfig {
  const warnings = opts?.warnings ?? [];
  return loadMcpServers({
    userPath: opts?.userPath ?? cliUserConfigPath(stateDir),
    projectRoot,
    warnings,
  });
}

export function openMcpApprovals(stateDir: string): OutsideApprovals {
  return new OutsideApprovals(stateDir);
}

export function openMcpStores(stateDir: string): { store: McpDefinitionStore; allowed: AllowedTools } {
  return {
    store: openDefinitionStore(stateDir),
    allowed: openAllowedTools(stateDir),
  };
}

export function mcpOutsideItemsForState(stateDir: string, projectRoot: string, userPath?: string): OutsideItem[] {
  const config = loadMcpConfigForProject(stateDir, projectRoot, { userPath, warnings: [] });
  return config.servers.map((entry) => entry.item);
}

function reportMcpMessages(warnings: readonly string[], config: McpConfig, onWarning?: (message: string) => void): void {
  if (!onWarning) return;
  for (const w of warnings) onWarning(w);
  for (const err of config.errors) onWarning(err);
}

const reportedWarnings = new WeakMap<object, Set<string>>();

/** Sends each distinct service warning to onWarning once for the life of that service (a run or a session). */
export function reportMcpWarnings(mcp: object | undefined, onWarning?: (message: string) => void): void {
  if (!mcp || !onWarning) return;
  const read = (mcp as { warnings?: () => string[] }).warnings;
  if (typeof read !== "function") return;
  let seen = reportedWarnings.get(mcp);
  if (!seen) {
    seen = new Set<string>();
    reportedWarnings.set(mcp, seen);
  }
  for (const message of read.call(mcp)) {
    if (seen.has(message)) continue;
    seen.add(message);
    onWarning(message);
  }
}

export function openMcpSetForProject(opts: OpenMcpSetOptions): McpService | undefined {
  const warnings = opts.warnings ?? [];
  const config = loadMcpConfigForProject(opts.stateDir, opts.projectRoot, {
    userPath: opts.userPath,
    warnings,
  });
  reportMcpMessages(warnings, config, opts.onWarning);
  if (config.servers.length === 0) return undefined;
  const approvals = opts.approvals ?? new OutsideApprovals(opts.stateDir);
  // Each MCP set owns its launcher so closing one run never stops another run's servers.
  const launcher = new OutsideLauncher({ stateDir: opts.stateDir, approvals });
  const store = opts.store ?? openDefinitionStore(opts.stateDir);
  const allowed = opts.allowed ?? openAllowedTools(opts.stateDir);
  return createMcpSet({
    config,
    stateDir: opts.stateDir,
    projectRoot: opts.projectRoot,
    approvals,
    launcher,
    store,
    allowed,
    ...(opts.clientLimits ? { clientLimits: opts.clientLimits } : {}),
  });
}

function entryFingerprint(entry: McpServerEntry): string {
  const { item } = entry;
  return JSON.stringify({
    layer: item.layer,
    definedIn: item.definedIn,
    projectRoot: item.projectRoot ?? null,
    run: item.run,
    env: item.env,
    headers: item.headers,
    settings: item.settings,
  });
}

function builtinToolNames(): Set<string> {
  const names = new Set<string>([MCP_SEARCH_TOOL.toLowerCase(), MCP_CALL_TOOL.toLowerCase()]);
  for (const name of defaultCatalog().knownTools) names.add(name.toLowerCase());
  for (const set of Object.values(TOOLSETS)) for (const t of set.tools) names.add(t.name.toLowerCase());
  return names;
}

interface ServerSlot {
  entry: McpServerEntry;
  fingerprint: string;
  service: McpService;
}

export function createSessionMcp(opts: {
  stateDir: string;
  projectRoot: string;
  config: McpConfig;
  approvals?: OutsideApprovals;
  store?: McpDefinitionStore;
  allowed?: AllowedTools;
  clientLimits?: OpenMcpClientLimits;
}): SessionMcp {
  const approvals = opts.approvals ?? new OutsideApprovals(opts.stateDir);
  const store = opts.store ?? openDefinitionStore(opts.stateDir);
  const allowed = opts.allowed ?? openAllowedTools(opts.stateDir);
  const slots = new Map<string, ServerSlot>();
  const pendingCloses = new Set<Promise<void>>();
  let order: string[] = [];
  let showInFull: string[] = [];
  let mergedWarnings: string[] = [];
  let closed = false;
  let cachedBuiltins: Set<string> | undefined;

  const getBuiltins = (): Set<string> => (cachedBuiltins ??= builtinToolNames());

  const trackClose = (svc: McpService): void => {
    const p = svc.close().catch(() => undefined).finally(() => {
      pendingCloses.delete(p);
    });
    pendingCloses.add(p);
  };

  const makeSlot = (entry: McpServerEntry): ServerSlot => {
    const launcher = new OutsideLauncher({ stateDir: opts.stateDir, approvals });
    const service = createMcpSet({
      config: { servers: [entry], showInFull: [], errors: [] },
      stateDir: opts.stateDir,
      projectRoot: opts.projectRoot,
      approvals,
      launcher,
      store,
      allowed,
      ...(opts.clientLimits ? { clientLimits: opts.clientLimits } : {}),
    });
    return {
      entry,
      fingerprint: entryFingerprint(entry),
      service,
    };
  };

  const sync = (config: McpConfig): boolean => {
    if (closed) return false;
    const nextNames = new Set(config.servers.map((e) => e.item.name));
    for (const [name, slot] of slots) {
      if (!nextNames.has(name)) {
        slots.delete(name);
        trackClose(slot.service);
      }
    }
    const nextOrder: string[] = [];
    for (const entry of config.servers) {
      const name = entry.item.name;
      nextOrder.push(name);
      const fp = entryFingerprint(entry);
      const existing = slots.get(name);
      if (existing && existing.fingerprint === fp) {
        existing.entry = entry;
        continue;
      }
      if (existing) trackClose(existing.service);
      slots.set(name, makeSlot(entry));
    }
    order = nextOrder;
    showInFull = [...config.showInFull];
    return order.length > 0;
  };

  sync(opts.config);

  const orderedSlots = (): ServerSlot[] =>
    order.map((name) => slots.get(name)).filter((s): s is ServerSlot => s !== undefined);

  const slotForTool = (finalName: string): ServerSlot | undefined => {
    const split = splitMcpToolName(finalName);
    return split ? slots.get(split.server) : undefined;
  };

  const waitPendingCloses = async (): Promise<void> => {
    while (pendingCloses.size > 0) {
      await Promise.allSettled([...pendingCloses]);
    }
  };

  return {
    get serverCount() {
      return slots.size;
    },

    sync,
    waitPendingCloses,

    promptServers() {
      const visible: Array<{ name: string; purpose?: string }> = [];
      for (const slot of orderedSlots()) {
        const listed = slot.service.promptServers();
        if (listed.length === 0) continue;
        visible.push(slot.entry.purpose !== undefined ? { name: slot.entry.item.name, purpose: slot.entry.purpose } : { name: slot.entry.item.name });
      }
      const out: Array<{ name: string; purpose?: string }> = [];
      let used = 0;
      for (let i = 0; i < visible.length; i++) {
        const item = visible[i]!;
        const cost = estimateTokens(`- ${item.name}${item.purpose ? `: ${item.purpose}` : ""}\n`);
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
      return slotForTool(finalName)?.service.lookup(finalName);
    },

    shownInFull() {
      const builtins = getBuiltins();
      const warnings: string[] = [];
      const seenLower = new Map<string, string[]>();
      const candidates: Array<{ name: string; def: ToolDef }> = [];
      for (const name of showInFull) {
        const slot = slotForTool(name);
        if (!slot) continue;
        const state = slot.service.toolState(name)?.state;
        if (!state || state.status !== "on") continue;
        const lower = name.toLowerCase();
        if (builtins.has(lower)) {
          warnings.push(`${name}: clashes with a built-in tool, left out`);
          continue;
        }
        const def = slot.service.lookup(name);
        if (!def) continue;
        let group = seenLower.get(lower);
        if (!group) seenLower.set(lower, (group = []));
        group.push(name);
        candidates.push({ name, def });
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
      for (const { name, def } of candidates) {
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
      mergedWarnings = warnings;
      return out;
    },

    warnings() {
      const seen = new Set<string>(mergedWarnings);
      for (const slot of orderedSlots()) {
        for (const w of slot.service.warnings()) seen.add(w);
      }
      return [...seen];
    },

    rewrite(rawArgs) {
      if (isPlainObject(rawArgs) && typeof rawArgs["tool"] === "string") {
        const slot = slotForTool(rawArgs["tool"]);
        if (slot) return slot.service.rewrite(rawArgs);
      }
      if (!isPlainObject(rawArgs)) return { ok: false, message: "mcp_call arguments must be an object. Search with mcp_search first." };
      const tool = rawArgs["tool"];
      if (typeof tool !== "string" || tool.trim().length === 0) return { ok: false, message: "Missing tool name. Search with mcp_search first." };
      if (getBuiltins().has(tool.toLowerCase())) {
        return { ok: false, message: `"${tool}" is a built-in tool, not a server tool. Call it directly.` };
      }
      const args = rawArgs["arguments"] === undefined ? {} : rawArgs["arguments"];
      if (!isPlainObject(args)) return { ok: false, message: "arguments must be an object." };
      return { ok: false, message: `Unknown tool "${tool}". Search with mcp_search first.` };
    },

    async search(args, callCtx) {
      const serverFilter = typeof args?.server === "string" && args.server.trim().length > 0 ? args.server.trim() : undefined;
      if (serverFilter !== undefined) {
        const slot = slots.get(serverFilter);
        if (slot) return slot.service.search(args, callCtx);
        const known = orderedSlots()
          .filter((s) => s.service.promptServers().length > 0)
          .map((s) => s.entry.item.name);
        const safe = shortMcpError(serverFilter);
        return known.length > 0 ? `Unknown server "${safe}". Available servers: ${known.join(", ")}.` : `Unknown server "${safe}".`;
      }
      const list = orderedSlots();
      if (list.length === 1) return list[0]!.service.search(args, callCtx);
      const results = new Array<string>(list.length).fill("");
      await runWithLimit(list.map((slot, index) => ({ slot, index })), MAX_CONCURRENT_STARTS, async ({ slot, index }) => {
        try {
          results[index] = await slot.service.search({ query: args?.query }, callCtx);
        } catch (err) {
          results[index] = `- ${slot.entry.item.name}: could not be listed (${shortMcpError(err)})`;
        }
      });
      return results.filter((part) => part.trim().length > 0).join("\n\n");
    },

    toolState(finalName) {
      return slotForTool(finalName)?.service.toolState(finalName);
    },

    accept(finalName, defHash) {
      return slotForTool(finalName)?.service.accept(finalName, defHash) ?? false;
    },

    itemNeedingApproval(tool, args) {
      if (tool === "mcp_search") {
        if (!isPlainObject(args) || typeof args["server"] !== "string" || args["server"].length === 0) return undefined;
        return slots.get(args["server"])?.service.itemNeedingApproval(tool, args);
      }
      return slotForTool(tool)?.service.itemNeedingApproval(tool, args);
    },

    items: () => orderedSlots().map((slot) => slot.entry.item),

    resetShownGuides(sessionId) {
      for (const slot of orderedSlots()) slot.service.resetShownGuides(sessionId);
    },

    mcpAllowed: (tool, defHash) => allowed.isAllowed(tool, defHash),

    async stopSession(sessionId) {
      await Promise.allSettled(orderedSlots().map((slot) => slot.service.stopSession(sessionId)));
      await waitPendingCloses();
    },

    async close() {
      if (closed) {
        await waitPendingCloses();
        return;
      }
      closed = true;
      const toClose = [...slots.values()].map((slot) => slot.service);
      slots.clear();
      order = [];
      await Promise.allSettled([...toClose.map((svc) => svc.close()), ...pendingCloses]);
    },
  };
}

export async function runWithMcpCleanup<T>(
  mcp: McpSet | undefined,
  fn: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!mcp) return fn(undefined);
  const controller = new AbortController();
  const stop = (): void => {
    controller.abort();
    void mcp.close().catch(() => undefined);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    return await fn(controller.signal);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await mcp.close().catch(() => undefined);
  }
}
