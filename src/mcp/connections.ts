import type { OutsideApprovals } from "../outside/approvals.ts";
import type { OutsideLauncher } from "../outside/launch.ts";
import { openMcpClient, terminateMcpClient, type OpenMcpClientLimits } from "./client.ts";
import type { McpCallContext, McpClient, McpDefinitionStore, McpRemembered, McpServerEntry } from "./types.ts";

export interface McpConnectionsOptions {
  projectRoot: string;
  approvals: OutsideApprovals;
  launcher: OutsideLauncher;
  store: McpDefinitionStore;
  clientLimits?: OpenMcpClientLimits;
}

export interface McpConnections {
  refreshApproval(entry: McpServerEntry, root?: string): string | null;
  cachedApproval(entry: McpServerEntry): string | null;
  loadRemembered(server: string, itemHash: string, fresh?: boolean): McpRemembered | undefined;
  setRemembered(server: string, itemHash: string, val: McpRemembered): McpRemembered;
  liveClientFor(sessionId: string, server: string): { client: McpClient; itemHash: string } | null;
  dropClient(sessionId: string, server: string): Promise<void>;
  ensureClient(entry: McpServerEntry, callCtx: McpCallContext): Promise<{ client: McpClient; itemHash: string }>;
  stopSession(sessionId: string): Promise<void>;
  close(): Promise<void>;
}

type ApprovalState = { approved: true; hash: string } | { approved: false; hash: null };

function partKey(key: string): string {
  return key.startsWith("path ") ? `file ${key.slice(5)}` : key;
}

function partMap(parts: Readonly<Record<string, string>>): Map<string, string> {
  const map = new Map<string, string>();
  for (const [key, value] of Object.entries(parts)) map.set(partKey(key), value);
  return map;
}

/** Files that did not exist when the item was approved and appeared while it started (pid files, logs). */
function onlyNewFilesAdded(before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>): boolean {
  const oldParts = partMap(before);
  const newParts = partMap(after);
  let added = false;
  for (const key of new Set([...oldParts.keys(), ...newParts.keys()])) {
    const oldValue = oldParts.get(key);
    const newValue = newParts.get(key);
    if (oldValue === newValue) continue;
    if (oldValue === "missing" && newValue !== undefined && newValue !== "missing") {
      added = true;
      continue;
    }
    return false;
  }
  return added;
}

export function createMcpConnections(opts: McpConnectionsOptions): McpConnections {
  const { projectRoot, approvals, launcher, store, clientLimits } = opts;
  const approvalCache = new Map<string, ApprovalState>();
  const clients = new Map<string, McpClient>();
  const clientHashes = new Map<string, string>();
  const starting = new Map<string, Promise<{ client: McpClient; itemHash: string }>>();
  let serviceClosed = false;

  const clientKey = (sessionId: string, server: string): string => `${sessionId}\0${server}`;
  const stopServerClients = async (server: string): Promise<void> => {
    const suffix = `\0${server}`;
    const toClose: McpClient[] = [];
    for (const [key, client] of clients) {
      if (!key.endsWith(suffix)) continue;
      clients.delete(key);
      clientHashes.delete(key);
      toClose.push(client);
    }
    await Promise.allSettled(toClose.map((c) => terminateMcpClient(c)));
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
      void stopServerClients(entry.item.name);
      return null;
    }
  };

  const cachedApproval = (entry: McpServerEntry): string | null => {
    const hit = approvalCache.get(entry.item.name);
    if (hit !== undefined) return hit.hash;
    return refreshApproval(entry);
  };

  const loadRemembered = (server: string, itemHash: string, _fresh = false): McpRemembered | undefined =>
    store.get(server, itemHash);

  const setRemembered = (_server: string, _itemHash: string, val: McpRemembered): McpRemembered => val;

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

  const dropClient = async (sessionId: string, server: string): Promise<void> => {
    const key = clientKey(sessionId, server);
    const client = clients.get(key);
    clients.delete(key);
    clientHashes.delete(key);
    if (client) await terminateMcpClient(client).catch(() => {});
  };

  const ensureClient = async (entry: McpServerEntry, callCtx: McpCallContext): Promise<{ client: McpClient; itemHash: string }> => {
    const server = entry.item.name;
    const key = clientKey(callCtx.sessionId, server);
    const live = liveClientFor(callCtx.sessionId, server);
    if (live) {
      const currentHash = refreshApproval(entry, callCtx.projectRoot);
      if (currentHash !== null && currentHash === live.itemHash) return live;
      await dropClient(callCtx.sessionId, server);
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
      let stillApproved = false;
      const now = launcher.inspectNow(entry.item, callCtx.projectRoot);
      const stored = approvals.latest(entry.item.kind, entry.item.name);
      if (stored && stored.hash === approved && (now.hash === approved || onlyNewFilesAdded(stored.parts, now.parts))) {
        stillApproved = true;
      }
      if (!stillApproved) {
        await terminateMcpClient(client).catch(() => {});
        throw new Error(`Server "${server}" needs approval: search with server set to its name.`);
      }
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

  return {
    refreshApproval,
    cachedApproval,
    loadRemembered,
    setRemembered,
    liveClientFor,
    dropClient,
    ensureClient,

    async stopSession(sessionId) {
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
