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

export function createMcpConnections(opts: McpConnectionsOptions): McpConnections {
  const { projectRoot, approvals, launcher, store, clientLimits } = opts;
  const approvalCache = new Map<string, ApprovalState>();
  const rememberedCache = new Map<string, McpRemembered | undefined>();
  const clients = new Map<string, McpClient>();
  const clientHashes = new Map<string, string>();
  const starting = new Map<string, Promise<{ client: McpClient; itemHash: string }>>();
  let serviceClosed = false;

  const clientKey = (sessionId: string, server: string): string => `${sessionId}\0${server}`;
  const rememberedKey = (server: string, itemHash: string): string => `${server}\0${itemHash}`;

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
