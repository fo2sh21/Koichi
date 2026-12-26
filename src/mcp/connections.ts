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

interface LiveClient {
  client: McpClient;
  itemHash: string;
  codeHash: string;
  root: string;
}

export function createMcpConnections(opts: McpConnectionsOptions): McpConnections {
  const { projectRoot, approvals, launcher, store, clientLimits } = opts;
  const approvalCache = new Map<string, ApprovalState>();
  const clients = new Map<string, LiveClient>();
  const starting = new Map<string, Promise<{ client: McpClient; itemHash: string }>>();
  let serviceClosed = false;

  const clientKey = (sessionId: string, server: string): string => `${sessionId}\0${server}`;

  const liveRecords = (server: string): LiveClient[] => {
    const out: LiveClient[] = [];
    const suffix = `\0${server}`;
    for (const [key, rec] of clients) {
      if (!key.endsWith(suffix)) continue;
      if (rec.client.closed) {
        clients.delete(key);
        approvalCache.delete(server);
        continue;
      }
      out.push(rec);
    }
    return out;
  };

  const stopServerClients = async (server: string): Promise<void> => {
    const suffix = `\0${server}`;
    const toClose: McpClient[] = [];
    for (const [key, rec] of clients) {
      if (!key.endsWith(suffix)) continue;
      clients.delete(key);
      toClose.push(rec.client);
    }
    await Promise.allSettled(toClose.map((c) => terminateMcpClient(c)));
  };

  const deny = (server: string): null => {
    void stopServerClients(server);
    approvalCache.set(server, { approved: false, hash: null });
    return null;
  };

  const stopListening = approvals.onRemoved((kind, name) => {
    if (kind !== "mcp-server") return;
    approvalCache.delete(name);
    void stopServerClients(name);
  });

  const checkFull = (entry: McpServerEntry, root: string): { hash: string; codeHash: string } | null => {
    try {
      const seen = launcher.approvedNow(entry.item, root);
      approvalCache.set(entry.item.name, { approved: true, hash: seen.hash });
      return { hash: seen.hash, codeHash: seen.codeHash ?? "" };
    } catch {
      return deny(entry.item.name);
    }
  };

  const refreshApproval = (entry: McpServerEntry, root = projectRoot): string | null => {
    const server = entry.item.name;
    const live = liveRecords(server);
    if (live.length > 0) {
      if (!live.every((rec) => launcher.stillApproved(entry.item, rec.root, rec.itemHash, rec.codeHash))) return deny(server);
      const hash = live[0]!.itemHash;
      approvalCache.set(server, { approved: true, hash });
      return hash;
    }
    return checkFull(entry, root)?.hash ?? null;
  };

  const cachedApproval = (entry: McpServerEntry): string | null => {
    const server = entry.item.name;
    if (liveRecords(server).length > 0) return refreshApproval(entry);
    const hit = approvalCache.get(server);
    if (hit !== undefined) return hit.hash;
    return refreshApproval(entry);
  };

  const loadRemembered = (server: string, itemHash: string, _fresh = false): McpRemembered | undefined =>
    store.get(server, itemHash);

  const setRemembered = (_server: string, _itemHash: string, val: McpRemembered): McpRemembered => val;

  const liveClientFor = (sessionId: string, server: string): { client: McpClient; itemHash: string } | null => {
    const key = clientKey(sessionId, server);
    const rec = clients.get(key);
    if (!rec) return null;
    if (rec.client.closed) {
      clients.delete(key);
      approvalCache.delete(server);
      return null;
    }
    return { client: rec.client, itemHash: rec.itemHash };
  };

  const dropClient = async (sessionId: string, server: string): Promise<void> => {
    const key = clientKey(sessionId, server);
    const rec = clients.get(key);
    clients.delete(key);
    if (rec) await terminateMcpClient(rec.client).catch(() => {});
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
      const checked = checkFull(entry, callCtx.projectRoot);
      if (!checked) throw new Error(`Server "${server}" needs approval: search with server set to its name.`);
      const approved = checked.hash;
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
      if (!launcher.stillApproved(entry.item, callCtx.projectRoot, approved, checked.codeHash)) {
        await terminateMcpClient(client).catch(() => {});
        deny(server);
        throw new Error(`Server "${server}" needs approval: search with server set to its name.`);
      }
      if (serviceClosed) {
        await client.close().catch(() => {});
        throw new Error("Koichi is shutting down.");
      }
      clients.set(key, { client, itemHash: approved, codeHash: checked.codeHash, root: callCtx.projectRoot });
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
      for (const [key, rec] of clients) {
        if (!key.startsWith(prefix)) continue;
        clients.delete(key);
        approvalCache.delete(key.slice(prefix.length));
        toClose.push(rec.client);
      }
      await Promise.allSettled(toClose.map((c) => c.close()));
      await launcher.stopSession(sessionId);
    },

    async close() {
      serviceClosed = true;
      stopListening();
      await Promise.allSettled([...starting.values()]);
      const toClose = [...clients.values()].map((rec) => rec.client);
      clients.clear();
      approvalCache.clear();
      await Promise.allSettled(toClose.map((c) => c.close()));
      await launcher.close();
    },
  };
}
