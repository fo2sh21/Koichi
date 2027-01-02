import { ACCEPTED_TOO_LARGE_REASON, TOO_LARGE_CHECK_REASON } from "./check.ts";
import { mcpCallMayAsk } from "./call-context.ts";
import type { McpConnections } from "./connections.ts";
import { isAcceptedByPerson, REASON_NO_ACCEPTED, REASON_UNREADABLE } from "./definitions.ts";
import { findNeedsLogin } from "./http-helpers.ts";
import { searchTools } from "./search.ts";
import {
  checkResourceUri,
  cleanMcpGuide,
  RESOURCE_TOOL_NAME,
  runWithLimit,
  shortMcpError,
  type McpToolExecution,
} from "./server-tool.ts";
import {
  McpConnectionLost,
  McpServerError,
  type McpCallContext,
  type McpCallResult,
  type McpConfig,
  type McpDefinitionStore,
  type McpRemembered,
  type McpServerEntry,
  type McpToolState,
} from "./types.ts";

export const MAX_GUIDE_DISPLAY_CHARS = 4_000;
export const MAX_CONCURRENT_STARTS = 4;
export const MAX_UNANSWERED_CHECK_ATTEMPTS = 3;

export type McpServerCheck = (server: string) => { ok: true } | { ok: false; reason: string };

const checkAttempts = new WeakMap<object, Map<string, number>>();
const checkWarnings = new WeakMap<object, Set<string>>();
const loginWarnings = new WeakMap<object, Map<string, string>>();

export function mcpCheckWarnings(conn: object): string[] {
  return [...(checkWarnings.get(conn) ?? [])];
}

export function mcpLoginWarnings(conn: object): string[] {
  return [...(loginWarnings.get(conn)?.values() ?? [])];
}

function needsLoginText(server: string, callCtx: McpCallContext): string {
  return mcpCallMayAsk(callCtx)
    ? `Server "${server}" needs you to log in: run "koichi mcp login ${server}".`
    : `Server "${server}" was skipped because it needs a login; run "koichi mcp login ${server}".`;
}

function noteNeedsLogin(conn: McpConnections, server: string, callCtx: McpCallContext): string {
  const text = needsLoginText(server, callCtx);
  let map = loginWarnings.get(conn);
  if (!map) {
    map = new Map();
    loginWarnings.set(conn, map);
  }
  map.set(server, text);
  return text;
}

function clearNeedsLogin(conn: McpConnections, server: string): void {
  loginWarnings.get(conn)?.delete(server);
}

function attemptsFor(conn: object): Map<string, number> {
  let map = checkAttempts.get(conn);
  if (!map) {
    map = new Map();
    checkAttempts.set(conn, map);
  }
  return map;
}

function addCheckWarning(conn: object, server: string, tool: string): void {
  let set = checkWarnings.get(conn);
  if (!set) {
    set = new Set();
    checkWarnings.set(conn, set);
  }
  set.add(`${server}__${tool}: the check gave no answer; its text was not checked`);
}

function attemptKey(callCtx: McpCallContext, server: string, itemHash: string, tool: string, defHash: string): string {
  return `${callCtx.sessionId}\u0000${server}\u0000${itemHash}\u0000${tool}\u0000${defHash}`;
}

function heldForPerson(tool: McpToolState): boolean {
  return (
    tool.reason === REASON_UNREADABLE ||
    tool.reason === REASON_NO_ACCEPTED ||
    tool.reason === ACCEPTED_TOO_LARGE_REASON
  );
}

export function hasResourceCollision(remembered: McpRemembered): boolean {
  return remembered.resources.length > 0 && remembered.tools.some((t) => t.definition.name === RESOURCE_TOOL_NAME);
}

function needsApprovalMessage(server: string, callCtx: McpCallContext): string {
  return mcpCallMayAsk(callCtx)
    ? `Server "${server}" needs approval: search with server set to its name.`
    : `Server "${server}" is not approved and cannot be approved in this run.`;
}

function needsApprovalNote(server: string, callCtx: McpCallContext): string {
  return mcpCallMayAsk(callCtx)
    ? `${server}: needs approval: search with server set to its name`
    : `${server}: not approved and cannot be approved in this run`;
}

function assertResourceAllowed(server: string, remembered: McpRemembered, uri: string): void {
  if (hasResourceCollision(remembered)) {
    throw new Error(`Resources on "${server}" are unavailable because it has a tool named "${RESOURCE_TOOL_NAME}".`);
  }
  const check = checkResourceUri(remembered.resources, uri);
  if (!check.allowed) {
    throw new Error(check.reason);
  }
}

export async function applyMcpCheck(
  store: McpDefinitionStore,
  conn: McpConnections,
  server: string,
  itemHash: string,
  remembered: McpRemembered,
  callCtx: McpCallContext,
): Promise<McpRemembered> {
  let changed = false;
  if (callCtx.acceptClean) {
    for (const tool of remembered.tools) {
      if (tool.status === "unchecked" && tool.textChecked && !heldForPerson(tool)) {
        changed = store.setStatus(server, itemHash, tool.definition.name, tool.defHash, "on") || changed;
      }
    }
  }
  const current = changed ? (conn.loadRemembered(server, itemHash, true) ?? remembered) : remembered;
  if (!callCtx.check) return current;
  const attempts = attemptsFor(conn);
  const pending = current.tools.filter(
    (t) => !t.textChecked && !isAcceptedByPerson(t) && (t.status === "unchecked" || t.status === "on"),
  );
  const toCheck = pending.filter((t) => {
    const key = attemptKey(callCtx, server, itemHash, t.definition.name, t.defHash);
    return (attempts.get(key) ?? 0) < MAX_UNANSWERED_CHECK_ATTEMPTS;
  });
  if (toCheck.length === 0) return current;
  const accepted = toCheck.some((t) => t.status === "unchecked")
    ? current.tools.filter((t) => t.status === "on").map((t) => t.definition)
    : [];
  for (const tool of toCheck) {
    const key = attemptKey(callCtx, server, itemHash, tool.definition.name, tool.defHash);
    attempts.set(key, (attempts.get(key) ?? 0) + 1);
  }
  let verdicts: ReadonlyMap<string, { verdict: string; why: string }>;
  try {
    verdicts = await callCtx.check(
      { server, tools: toCheck, ...(accepted.length > 0 ? { accepted } : {}) },
      callCtx.signal,
    );
  } catch {
    for (const tool of toCheck) addCheckWarning(conn, server, tool.definition.name);
    return current;
  }
  const flagged = (name: string) => ["suspicious", "new_powers"].includes(verdicts.get(name)?.verdict ?? "");
  const compared = accepted.some((def) => !flagged(def.name));
  let updated = false;
  for (const tool of toCheck) {
    const name = tool.definition.name;
    const result = verdicts.get(name);
    if (!result) {
      addCheckWarning(conn, server, name);
      continue;
    }
    if (result.verdict === "unanswered") {
      addCheckWarning(conn, server, name);
      if (result.why === TOO_LARGE_CHECK_REASON) {
        if (tool.reason !== result.why) {
          updated = store.setStatus(server, itemHash, name, tool.defHash, "unchecked", result.why) || updated;
        }
      } else if (result.why === ACCEPTED_TOO_LARGE_REASON) {
        updated = store.markTextChecked(server, itemHash, name, tool.defHash) || updated;
        updated = store.setStatus(server, itemHash, name, tool.defHash, "unchecked", result.why) || updated;
      }
      continue;
    }
    if (tool.status === "on") {
      if (result.verdict === "clean") {
        updated = store.markTextChecked(server, itemHash, name, tool.defHash) || updated;
      } else {
        updated = store.setStatus(server, itemHash, name, tool.defHash, "off", result.why || "flagged by check") || updated;
      }
    } else if (result.verdict === "clean") {
      updated = store.markTextChecked(server, itemHash, name, tool.defHash) || updated;
      if (tool.reason === REASON_UNREADABLE) continue;
      if (tool.previous === undefined && !compared) {
        updated = store.setStatus(server, itemHash, name, tool.defHash, "unchecked", REASON_NO_ACCEPTED) || updated;
      } else if (callCtx.acceptClean) {
        updated = store.setStatus(server, itemHash, name, tool.defHash, "on") || updated;
      }
    } else {
      updated = store.setStatus(server, itemHash, name, tool.defHash, "off", result.why || "flagged by check") || updated;
    }
  }
  return updated ? (conn.loadRemembered(server, itemHash, true) ?? current) : current;
}

export async function listAndRememberMcp(
  store: McpDefinitionStore,
  conn: McpConnections,
  entry: McpServerEntry,
  callCtx: McpCallContext,
): Promise<McpRemembered> {
  const { client, itemHash } = await conn.ensureClient(entry, callCtx);
  const listing = await client.list(callCtx.signal);
  clearNeedsLogin(conn, entry.item.name);
  const remembered = conn.setRemembered(entry.item.name, itemHash, store.remember(entry.item.name, itemHash, listing));
  return applyMcpCheck(store, conn, entry.item.name, itemHash, remembered, callCtx);
}

async function beforeMcpCall<T>(server: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof McpConnectionLost) {
      throw new McpServerError(`Server "${server}" disconnected before the call was sent; the call was not sent.`);
    }
    throw err;
  }
}

export async function runMcpCall(
  entries: ReadonlyMap<string, McpServerEntry>,
  store: McpDefinitionStore,
  conn: McpConnections,
  exec: McpToolExecution,
  callCtx: McpCallContext,
  checkServer?: McpServerCheck,
): Promise<McpCallResult> {
  const verifyServer = async (): Promise<void> => {
    const checked = checkServer?.(exec.server);
    if (checked && !checked.ok) {
      await conn.stopServer(exec.server);
      throw new Error(checked.reason);
    }
  };
  try {
    await verifyServer();
    const live = await beforeMcpCall(exec.server, async () => {
      const entry = entries.get(exec.server);
      if (!entry) throw new Error(`Server "${exec.server}" is not configured.`);
      if (!callCtx.mayStart) throw new Error("Starting MCP servers is not allowed in this mode.");
      let live = conn.liveClientFor(callCtx.sessionId, exec.server);
      if (live) {
        const currentHash = conn.refreshApproval(entry, callCtx.projectRoot, callCtx.sessionId);
        if (currentHash === null || currentHash !== live.itemHash) {
          await conn.dropClient(callCtx.sessionId, exec.server);
          if (currentHash === null) throw new Error(needsApprovalMessage(exec.server, callCtx));
          live = null;
        }
      }
      if (!live) {
        live = await conn.ensureClient(entry, callCtx);
      }
      const listing = await live.client.list(callCtx.signal);
      clearNeedsLogin(conn, exec.server);
      let remembered = conn.setRemembered(exec.server, live.itemHash, store.remember(exec.server, live.itemHash, listing));
      remembered = await applyMcpCheck(store, conn, exec.server, live.itemHash, remembered, callCtx);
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
      return live;
    });
    await verifyServer();
    if (exec.isResource) {
      return await live.client.readResource(String(exec.args["uri"] ?? ""), callCtx.signal);
    }
    return await live.client.call(exec.tool, exec.args, callCtx.signal);
  } catch (err) {
    if (findNeedsLogin(err)) {
      return { text: noteNeedsLogin(conn, exec.server, callCtx), isError: false };
    }
    throw err;
  }
}

export async function searchMcpServers(input: {
  config: McpConfig;
  entries: ReadonlyMap<string, McpServerEntry>;
  store: McpDefinitionStore;
  conn: McpConnections;
  shownGuides: Map<string, Set<string>>;
  args: { query?: string; server?: string };
  callCtx: McpCallContext;
  checkServer?: McpServerCheck;
}): Promise<string> {
  const { config, entries, store, conn, shownGuides, args, callCtx, checkServer } = input;
  const serverFilter = typeof args?.server === "string" && args.server.trim().length > 0 ? args.server.trim() : undefined;
  const notes: string[] = [];
  const rememberedList: McpRemembered[] = [];
  if (serverFilter !== undefined) {
    const entry = entries.get(serverFilter);
    if (!entry) {
      const known = config.servers
        .filter((s) => s.item.layer === "user" || conn.refreshApproval(s, callCtx.projectRoot, callCtx.sessionId) !== null)
        .map((s) => s.item.name);
      const safe = shortMcpError(serverFilter);
      return known.length > 0 ? `Unknown server "${safe}". Available servers: ${known.join(", ")}.` : `Unknown server "${safe}".`;
    }
    const checked = checkServer?.(serverFilter);
    if (checked && !checked.ok) {
      await conn.stopServer(serverFilter);
      return checked.reason;
    }
    const hash = conn.refreshApproval(entry, callCtx.projectRoot, callCtx.sessionId);
    if (!hash) return needsApprovalMessage(entry.item.name, callCtx);
    let remembered = conn.loadRemembered(entry.item.name, hash, true);
    if (!remembered) {
      if (!callCtx.mayStart) return `Server "${entry.item.name}" has not been listed yet and cannot be looked up in this mode.`;
      try {
        remembered = await listAndRememberMcp(store, conn, entry, callCtx);
      } catch (err) {
        if (findNeedsLogin(err)) return noteNeedsLogin(conn, entry.item.name, callCtx);
        return `Could not list server "${entry.item.name}": ${shortMcpError(err)}`;
      }
    } else {
      remembered = await applyMcpCheck(store, conn, entry.item.name, hash, remembered, callCtx);
    }
    rememberedList.push(remembered);
  } else {
    const toStart: McpServerEntry[] = [];
    for (const entry of config.servers) {
      const checked = checkServer?.(entry.item.name);
      if (checked && !checked.ok) {
        await conn.stopServer(entry.item.name);
        notes.push(`- ${entry.item.name}: ${checked.reason}`);
        continue;
      }
      const hash = conn.refreshApproval(entry, callCtx.projectRoot, callCtx.sessionId);
      if (!hash) {
        notes.push(`- ${needsApprovalNote(entry.item.name, callCtx)}`);
        continue;
      }
      const remembered = conn.loadRemembered(entry.item.name, hash, true);
      if (remembered) rememberedList.push(await applyMcpCheck(store, conn, entry.item.name, hash, remembered, callCtx));
      else if (callCtx.mayStart) toStart.push(entry);
      else notes.push(`- ${entry.item.name}: cannot be looked up in this mode`);
    }
    await runWithLimit(toStart, MAX_CONCURRENT_STARTS, async (entry) => {
      try {
        rememberedList.push(await listAndRememberMcp(store, conn, entry, callCtx));
      } catch (err) {
        if (findNeedsLogin(err)) {
          notes.push(`- ${needsLoginText(entry.item.name, callCtx)}`);
          noteNeedsLogin(conn, entry.item.name, callCtx);
          return;
        }
        notes.push(`- ${entry.item.name}: could not be listed (${shortMcpError(err)})`);
      }
    });
  }
  const parts = [searchTools(rememberedList, { query: args?.query, server: serverFilter })];
  if (rememberedList.some((r) => r.tools.some((t) => (t.status === "on" || t.status === "unchecked") && !t.textChecked))) {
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
}
