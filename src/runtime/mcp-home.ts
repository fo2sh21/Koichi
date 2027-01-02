import { isFolderTrusted } from "../config/folder-trust.ts";
import { isMcpEntryApproved, loadMcpServers, registerMcpConfigSecrets, type McpLayerErrors } from "../config/mcp.ts";
import { openAllowedTools, type AllowedTools } from "../mcp/allowed.ts";
import type { OpenMcpClientLimits } from "../mcp/client.ts";
import { openDefinitionStore } from "../mcp/definitions.ts";
import { cleanMcpToolName, isPlainObject, runWithLimit, shortMcpError, splitMcpToolName } from "../mcp/server-tool.ts";
import { mcpWiringOverrides, type McpWiringOverrides } from "../mcp/wiring.ts";
import {
  automaticShownInFullTools,
  createMcpSet,
  finishShownInFullTools,
  limitPromptServers,
  MAX_CONCURRENT_STARTS,
  type McpService,
  type ShownInFullTool,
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
import type { OutsideItem, OutsideLayer } from "../outside/item.ts";
import { OutsideLauncher } from "../outside/launch.ts";
import { defaultCatalog } from "../tools/catalog.ts";
import { TOOLSETS } from "../tools/toolsets.ts";
import {
  createMcpConfigWatch,
  entryFingerprint,
  fingerprintsOf,
  layerReadError,
  sortMcpServers,
  type McpWatchSnapshot,
} from "./mcp-config-watch.ts";
import { cliUserConfigPath } from "./operator-setup.ts";

export interface OpenMcpSetOptions extends McpWiringOverrides {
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
  rereadServerApproval(name: string): void;
  waitPendingCloses(): Promise<void>;
}

export function loadMcpConfigForProject(
  stateDir: string,
  projectRoot: string,
  opts?: { userPath?: string; warnings?: string[]; readErrors?: string[]; layerErrors?: McpLayerErrors },
): McpConfig {
  const warnings = opts?.warnings ?? [];
  return loadMcpServers({
    userPath: opts?.userPath ?? cliUserConfigPath(stateDir),
    projectRoot,
    stateDir,
    warnings,
    ...(opts?.readErrors ? { readErrors: opts.readErrors } : {}),
    ...(opts?.layerErrors ? { layerErrors: opts.layerErrors } : {}),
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
  const userPath = opts.userPath ?? cliUserConfigPath(opts.stateDir);
  const watch = createMcpConfigWatch({ stateDir: opts.stateDir, projectRoot: opts.projectRoot, userPath });
  const layerErrors: McpLayerErrors = {};
  const config = loadMcpConfigForProject(opts.stateDir, opts.projectRoot, {
    userPath,
    warnings,
    layerErrors,
  });
  reportMcpMessages(warnings, config, opts.onWarning);
  if (config.servers.length === 0) return undefined;
  watch.seed(config, layerErrors);
  const expected = fingerprintsOf(config);
  const layers = new Map(config.servers.map((entry) => [entry.item.name, entry.item.layer]));
  let sawTrusted = isFolderTrusted(opts.stateDir, opts.projectRoot);
  const checkServer = (server: string) => {
    const snapshot = watch.snapshot();
    if (snapshot.trusted) sawTrusted = true;
    const layer = layers.get(server) ?? snapshot.config.servers.find((entry) => entry.item.name === server)?.item.layer;
    if (sawTrusted && !snapshot.trusted && layer !== "user") {
      return { ok: false as const, reason: serverFolderUntrusted(server, true) };
    }
    if (layer !== undefined) {
      if (layerReadError(snapshot.layerErrors, layer) !== null) {
        return { ok: false as const, reason: serverSettingsUnreadable(server, true) };
      }
    } else if (Object.values(snapshot.layerErrors).some((message) => message !== undefined)) {
      return { ok: false as const, reason: serverSettingsUnreadable(server, true) };
    }
    const expectedFp = expected.get(server);
    if (expectedFp !== undefined && snapshot.fingerprints.get(server) === expectedFp) return { ok: true as const };
    return { ok: false as const, reason: serverSettingsChanged(server, true) };
  };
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
    checkServer,
    ...mcpWiringOverrides({ ...opts, stateDir: opts.stateDir }),
    ...(opts.clientLimits ? { clientLimits: opts.clientLimits } : {}),
  });
}

function serverSettingsChanged(server: string, newRunNeeded: boolean): string {
  return newRunNeeded
    ? `Server "${server}" settings changed; start a new run, then search for the tool again.`
    : `Server "${server}" settings changed; search for the tool again.`;
}

function serverSettingsUnreadable(server: string, newRunNeeded: boolean): string {
  return newRunNeeded
    ? `Server "${server}" settings could not be read; start a new run, then search for the tool again.`
    : `Server "${server}" settings could not be read; search for the tool again.`;
}

function serverFolderUntrusted(server: string, newRunNeeded: boolean): string {
  return newRunNeeded
    ? `Server "${server}" cannot be used because the project folder is no longer trusted; start a new run.`
    : `Server "${server}" cannot be used because the project folder is no longer trusted; search for the tool again.`;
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

export function createSessionMcp(opts: McpWiringOverrides & {
  stateDir: string;
  projectRoot: string;
  config: McpConfig;
  userPath?: string;
  approvals?: OutsideApprovals;
  store?: McpDefinitionStore;
  allowed?: AllowedTools;
  clientLimits?: OpenMcpClientLimits;
}): SessionMcp {
  const approvals = opts.approvals ?? new OutsideApprovals(opts.stateDir);
  const store = opts.store ?? openDefinitionStore(opts.stateDir);
  const allowed = opts.allowed ?? openAllowedTools(opts.stateDir);
  const wiring = mcpWiringOverrides({ ...opts, stateDir: opts.stateDir });
  const slots = new Map<string, ServerSlot>();
  const pendingCloses = new Set<Promise<void>>();
  let order: string[] = [];
  let showInFull: string[] = [];
  let mergedWarnings: string[] = [];
  let closed = false;
  let cachedBuiltins: Set<string> | undefined;
  let syncImpl: ((config: McpConfig) => boolean) | undefined;
  const userPath = opts.userPath ?? cliUserConfigPath(opts.stateDir);
  const watch = createMcpConfigWatch({ stateDir: opts.stateDir, projectRoot: opts.projectRoot, userPath });
  let sawTrusted = isFolderTrusted(opts.stateDir, opts.projectRoot);
  const configForSnapshot = (snapshot: McpWatchSnapshot): McpConfig => {
    const inSnapshot = new Set(snapshot.config.servers.map((entry) => entry.item.name));
    const preserved: McpServerEntry[] = [];
    for (const slot of slots.values()) {
      if (inSnapshot.has(slot.entry.item.name)) continue;
      if (layerReadError(snapshot.layerErrors, slot.entry.item.layer) !== null) preserved.push(slot.entry);
    }
    if (preserved.length === 0) return snapshot.config;
    return { ...snapshot.config, servers: sortMcpServers([...snapshot.config.servers, ...preserved]) };
  };
  const serverBlockReason = (snapshot: McpWatchSnapshot, server: string, layer: OutsideLayer | undefined): string | null => {
    if (sawTrusted && !snapshot.trusted && layer !== "user") return serverFolderUntrusted(server, false);
    if (layer !== undefined) {
      if (layerReadError(snapshot.layerErrors, layer) !== null) return serverSettingsUnreadable(server, false);
    } else if (Object.values(snapshot.layerErrors).some((message) => message !== undefined)) {
      return serverSettingsUnreadable(server, false);
    }
    return null;
  };
  const checkServer = (server: string) => {
    const snapshot = watch.snapshot();
    if (snapshot.trusted) sawTrusted = true;
    const slot = slots.get(server);
    const layer = slot?.entry.item.layer ?? snapshot.config.servers.find((entry) => entry.item.name === server)?.item.layer;
    const blocked = serverBlockReason(snapshot, server, layer);
    if (blocked !== null) return { ok: false as const, reason: blocked };
    const fresh = snapshot.fingerprints.get(server);
    if (slot && fresh !== undefined && slot.fingerprint === fresh) return { ok: true as const };
    syncImpl?.(configForSnapshot(snapshot));
    return { ok: false as const, reason: serverSettingsChanged(server, false) };
  };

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
      checkServer,
      ...wiring,
      ...(opts.clientLimits ? { clientLimits: opts.clientLimits } : {}),
    });
    return {
      entry,
      fingerprint: entryFingerprint(entry),
      service,
    };
  };

  const applySync = (config: McpConfig): boolean => {
    if (closed) return false;
    const source = opts.env ?? process.env;
    registerMcpConfigSecrets(config, source, (entry) =>
      isMcpEntryApproved(entry, opts.stateDir, opts.projectRoot, source),
    );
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
  const sync = (config: McpConfig): boolean => {
    if (closed) return false;
    watch.accept(config);
    return applySync(config);
  };
  syncImpl = applySync;

  applySync(opts.config);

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

  const collectAutoCandidates = (): ShownInFullTool[] | undefined => {
    const out: ShownInFullTool[] = [];
    for (const slot of orderedSlots()) {
      const tools = slot.service.rememberedOnToolsForFullDisplay();
      if (tools === undefined) return undefined;
      out.push(...tools);
    }
    return out;
  };

  return {
    get serverCount() {
      return slots.size;
    },

    sync,
    rereadServerApproval(name) {
      slots.get(name)?.service.rereadApproval();
    },
    rereadApproval() {
      for (const slot of slots.values()) slot.service.rereadApproval();
    },
    waitPendingCloses,

    promptServers() {
      const visible: Array<{ name: string; purpose?: string }> = [];
      for (const slot of orderedSlots()) {
        const listed = slot.service.promptServers();
        if (listed.length === 0) continue;
        visible.push(slot.entry.purpose !== undefined ? { name: slot.entry.item.name, purpose: slot.entry.purpose } : { name: slot.entry.item.name });
      }
      return limitPromptServers(visible);
    },

    lookup(finalName) {
      return slotForTool(finalName)?.service.lookup(finalName);
    },

    rememberedOnToolsForFullDisplay: collectAutoCandidates,

    shownInFull() {
      const builtins = getBuiltins();
      const autoCandidates = collectAutoCandidates();
      if (autoCandidates !== undefined) {
        const autoWarnings: string[] = [];
        const auto = automaticShownInFullTools(autoCandidates, builtins, autoWarnings);
        if (auto) {
          mergedWarnings = autoWarnings;
          return auto;
        }
      }
      const warnings: string[] = [];
      const candidates: ShownInFullTool[] = [];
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
        candidates.push({ name, def });
      }
      const out = finishShownInFullTools(candidates, warnings);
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
      const safeTool = cleanMcpToolName(tool);
      if (getBuiltins().has(tool.toLowerCase())) {
        return { ok: false, message: `"${safeTool}" is a built-in tool, not a server tool. Call it directly.` };
      }
      const args = rawArgs["arguments"] === undefined ? {} : rawArgs["arguments"];
      if (!isPlainObject(args)) return { ok: false, message: "arguments must be an object." };
      return { ok: false, message: `Unknown tool "${safeTool}". Search with mcp_search first.` };
    },

    async search(args, callCtx) {
      const snapshot = watch.snapshot();
      if (snapshot.trusted) sawTrusted = true;
      if (!closed) applySync(configForSnapshot(snapshot));
      const blockedFor = (slot: ServerSlot): string | null => {
        if (sawTrusted && !snapshot.trusted && slot.entry.item.layer !== "user") {
          return serverFolderUntrusted(slot.entry.item.name, false);
        }
        if (layerReadError(snapshot.layerErrors, slot.entry.item.layer) !== null) {
          return serverSettingsUnreadable(slot.entry.item.name, false);
        }
        return null;
      };
      const serverFilter = typeof args?.server === "string" && args.server.trim().length > 0 ? args.server.trim() : undefined;
      if (serverFilter !== undefined) {
        const slot = slots.get(serverFilter);
        if (slot) {
          const blocked = blockedFor(slot);
          if (blocked !== null) return blocked;
          return slot.service.search(args, callCtx);
        }
        const known = orderedSlots()
          .filter((s) => s.service.promptServers().length > 0 && blockedFor(s) === null)
          .map((s) => s.entry.item.name);
        const safe = shortMcpError(serverFilter);
        return known.length > 0 ? `Unknown server "${safe}". Available servers: ${known.join(", ")}.` : `Unknown server "${safe}".`;
      }
      const excluded: string[] = [];
      const searchable: ServerSlot[] = [];
      for (const slot of orderedSlots()) {
        const blocked = blockedFor(slot);
        if (blocked !== null) excluded.push(`- ${slot.entry.item.name}: ${blocked}`);
        else searchable.push(slot);
      }
      if (searchable.length === 1 && excluded.length === 0) return searchable[0]!.service.search(args, callCtx);
      if (searchable.length === 0) return excluded.join("\n");
      const results = new Array<string>(searchable.length).fill("");
      await runWithLimit(searchable.map((slot, index) => ({ slot, index })), MAX_CONCURRENT_STARTS, async ({ slot, index }) => {
        try {
          results[index] = await slot.service.search({ query: args?.query }, callCtx);
        } catch (err) {
          results[index] = `- ${slot.entry.item.name}: could not be listed (${shortMcpError(err)})`;
        }
      });
      const parts = results.filter((part) => part.trim().length > 0);
      if (excluded.length > 0) parts.push(excluded.join("\n"));
      return parts.join("\n\n");
    },

    toolState(finalName) {
      return slotForTool(finalName)?.service.toolState(finalName);
    },

    accept(finalName, defHash) {
      return slotForTool(finalName)?.service.accept(finalName, defHash) ?? false;
    },

    itemNeedingApproval(tool, args, sessionId) {
      if (tool === "mcp_search") {
        if (!isPlainObject(args) || typeof args["server"] !== "string" || args["server"].length === 0) return undefined;
        return slots.get(args["server"])?.service.itemNeedingApproval(tool, args, sessionId);
      }
      return slotForTool(tool)?.service.itemNeedingApproval(tool, args, sessionId);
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
