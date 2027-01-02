import type { OutsideApprovals } from "../outside/approvals.ts";
import type { OutsideItem } from "../outside/item.ts";
import type { OutsideLauncher } from "../outside/launch.ts";
import { openMcpClient, terminateMcpClient, type OpenMcpClientLimits } from "./client.ts";
import type { CheckedFetch, McpLogin } from "./link.ts";
import type { McpCallContext, McpClient, McpDefinitionStore, McpRemembered, McpServerEntry } from "./types.ts";

const HTTP_RECHECK_MS = 2_000;
const APPROVAL_REMOVED = Symbol("approval-removed");

export interface McpConnectionsOptions {
  projectRoot: string;
  approvals: OutsideApprovals;
  launcher: OutsideLauncher;
  store: McpDefinitionStore;
  clientLimits?: OpenMcpClientLimits;
  fetchFor?: (item: OutsideItem) => CheckedFetch;
  loginFor?: (entry: McpServerEntry) => McpLogin | undefined;
  env?: Readonly<Record<string, string | undefined>>;
  recheckMs?: number;
}

export interface McpConnections {
  refreshApproval(entry: McpServerEntry, root?: string, sessionId?: string): string | null;
  approvalNeeded(entry: McpServerEntry, root?: string, sessionId?: string): boolean;
  cachedApproval(entry: McpServerEntry): string | null;
  loadRemembered(server: string, itemHash: string, fresh?: boolean): McpRemembered | undefined;
  setRemembered(server: string, itemHash: string, val: McpRemembered): McpRemembered;
  liveClientFor(sessionId: string, server: string): { client: McpClient; itemHash: string } | null;
  dropClient(sessionId: string, server: string): Promise<void>;
  stopServer(server: string): Promise<void>;
  ensureClient(entry: McpServerEntry, callCtx: McpCallContext): Promise<{ client: McpClient; itemHash: string }>;
  stopSession(sessionId: string): Promise<void>;
  close(): Promise<void>;
}

type ApprovalState = { approved: true; hash: string } | { approved: false; hash: null };

interface LiveClient {
  client: McpClient;
  item: OutsideItem;
  itemHash: string;
  codeHash: string;
  root: string;
}

interface PendingStart {
  controller: AbortController;
  promise: Promise<{ client: McpClient; itemHash: string }>;
}

export function createMcpConnections(opts: McpConnectionsOptions): McpConnections {
  const { projectRoot, approvals, launcher, store, clientLimits, fetchFor, loginFor, env, recheckMs } = opts;
  const approvalCache = new Map<string, ApprovalState>();
  const clients = new Map<string, LiveClient>();
  const starting = new Map<string, PendingStart>();
  let httpRecheck: ReturnType<typeof setInterval> | null = null;
  let serviceClosed = false;

  const clientKey = (sessionId: string, server: string): string => `${sessionId}\0${server}`;

  const liveRecords = (server: string): LiveClient[] => {
    const out: LiveClient[] = [];
    const suffix = `\0${server}`;
    for (const [key, rec] of [...clients]) {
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

  const recordHealthy = (rec: LiveClient, currentItem?: OutsideItem, root?: string): boolean => {
    try {
      const item = currentItem && root !== undefined && rec.root === root ? currentItem : rec.item;
      return launcher.stillApproved(item, rec.root, rec.itemHash, rec.codeHash);
    } catch {
      return false;
    }
  };

  const stopHttpRecheck = (): void => {
    if (httpRecheck) clearInterval(httpRecheck);
    httpRecheck = null;
  };

  const hasLiveHttp = (): boolean => {
    for (const rec of clients.values()) {
      if (rec.item.run.type === "http") return true;
    }
    return false;
  };

  const startHttpRecheck = (): void => {
    if (httpRecheck) return;
    httpRecheck = setInterval(() => {
      for (const [key, rec] of [...clients]) {
        if (rec.item.run.type !== "http") continue;
        if (rec.client.closed) {
          clients.delete(key);
          approvalCache.delete(rec.item.name);
        } else if (!recordHealthy(rec)) {
          stopRecord(key, rec);
          approvalCache.delete(rec.item.name);
        }
      }
      if (!hasLiveHttp()) stopHttpRecheck();
    }, recheckMs ?? HTTP_RECHECK_MS);
    httpRecheck.unref?.();
  };

  const stopRecord = (key: string, rec: LiveClient): void => {
    clients.delete(key);
    void terminateMcpClient(rec.client).catch(() => {});
    if (!hasLiveHttp()) stopHttpRecheck();
  };

  const pruneLive = (server: string, currentItem?: OutsideItem, root?: string): LiveClient[] => {
    const healthy: LiveClient[] = [];
    const suffix = `\0${server}`;
    for (const [key, rec] of [...clients]) {
      if (!key.endsWith(suffix)) continue;
      if (!rec.client.closed && recordHealthy(rec, currentItem, root)) healthy.push(rec);
      else stopRecord(key, rec);
    }
    return healthy;
  };

  const stopServerClients = async (server: string): Promise<void> => {
    const suffix = `\0${server}`;
    for (const [key, pending] of [...starting]) {
      if (!key.endsWith(suffix)) continue;
      if (!pending.controller.signal.aborted) pending.controller.abort(APPROVAL_REMOVED);
    }
    const toClose: McpClient[] = [];
    for (const [key, rec] of clients) {
      if (!key.endsWith(suffix)) continue;
      clients.delete(key);
      toClose.push(rec.client);
    }
    await Promise.allSettled(toClose.map((c) => terminateMcpClient(c)));
    if (!hasLiveHttp()) stopHttpRecheck();
  };

  const stopListening = approvals.onRemoved((kind, name) => {
    if (kind !== "mcp-server") return;
    approvalCache.delete(name);
    void stopServerClients(name);
  });

  const checkFull = (entry: McpServerEntry, root: string): { hash: string; codeHash: string } | null => {
    const server = entry.item.name;
    try {
      const seen = launcher.approvedNow(entry.item, root);
      approvalCache.set(server, { approved: true, hash: seen.hash });
      return { hash: seen.hash, codeHash: seen.codeHash ?? "" };
    } catch {
      const healthy = pruneLive(server, entry.item, root);
      if (healthy.length === 0) approvalCache.set(server, { approved: false, hash: null });
      return null;
    }
  };

  const refreshApproval = (entry: McpServerEntry, root = projectRoot, sessionId?: string): string | null => {
    const server = entry.item.name;
    const healthy = pruneLive(server, entry.item, root);
    if (healthy.length > 0) {
      const own = sessionId === undefined ? healthy.find((rec) => rec.root === root) ?? healthy[0]! : clients.get(clientKey(sessionId, server));
      if (!own) return checkFull(entry, root)?.hash ?? null;
      approvalCache.set(server, { approved: true, hash: own.itemHash });
      return own.itemHash;
    }
    return checkFull(entry, root)?.hash ?? null;
  };

  const approvalNeeded = (entry: McpServerEntry, root = projectRoot, sessionId?: string): boolean => {
    const server = entry.item.name;
    if (sessionId !== undefined) {
      const key = clientKey(sessionId, server);
      const own = clients.get(key);
      if (own && !own.client.closed) {
        if (recordHealthy(own, entry.item, root)) return false;
        stopRecord(key, own);
      }
    }
    return checkFull(entry, root) === null;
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
      if (!hasLiveHttp()) stopHttpRecheck();
      return null;
    }
    if (rec.item.run.type === "http" && !recordHealthy(rec)) {
      stopRecord(key, rec);
      approvalCache.delete(server);
      return null;
    }
    return { client: rec.client, itemHash: rec.itemHash };
  };

  const dropClient = async (sessionId: string, server: string): Promise<void> => {
    const key = clientKey(sessionId, server);
    const rec = clients.get(key);
    clients.delete(key);
    if (!hasLiveHttp()) stopHttpRecheck();
    if (rec) await terminateMcpClient(rec.client).catch(() => {});
  };

  const stopServer = async (server: string): Promise<void> => {
    approvalCache.delete(server);
    await stopServerClients(server);
  };

  const ensureClient = async (entry: McpServerEntry, callCtx: McpCallContext): Promise<{ client: McpClient; itemHash: string }> => {
    const server = entry.item.name;
    const key = clientKey(callCtx.sessionId, server);
    if (serviceClosed) throw new Error("Koichi is shutting down.");
    const live = liveClientFor(callCtx.sessionId, server);
    if (live) {
      const rec = clients.get(key)!;
      if (recordHealthy(rec, entry.item, callCtx.projectRoot)) return live;
      await dropClient(callCtx.sessionId, server);
    }
    const inflight = starting.get(key);
    if (inflight) return inflight.promise;
    if (serviceClosed) throw new Error("Koichi is shutting down.");

    const controller = new AbortController();
    const callerSignal = callCtx.signal;
    const onCallerAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort(callerSignal.reason);
      else callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    const startPromise = (async () => {
      try {
        const checked = checkFull(entry, callCtx.projectRoot);
        if (!checked) throw new Error(`Server "${server}" needs approval: search with server set to its name.`);
        const approved = checked.hash;
        const prior = loadRemembered(server, approved);
        const isHttp = entry.item.run.type === "http";
        const client = await openMcpClient({
          launcher,
          item: entry.item,
          entry,
          sessionId: callCtx.sessionId,
          projectRoot: callCtx.projectRoot,
          ...(prior?.protocol === "legacy" ? { protocolHint: "legacy" as const } : {}),
          signal: controller.signal,
          ...(clientLimits ? { limits: clientLimits } : {}),
          ...(fetchFor ? { fetchFor } : {}),
          ...(loginFor ? { loginFor } : {}),
          ...(env ? { env } : {}),
          ...(isHttp ? { checkBeforeCall: () => launcher.stillApproved(entry.item, callCtx.projectRoot, approved, checked.codeHash) } : {}),
        });
        if (serviceClosed || controller.signal.aborted) {
          await terminateMcpClient(client).catch(() => {});
          throw new Error(serviceClosed ? "Koichi is shutting down." : "starting the server was cancelled");
        }
        if (!launcher.stillApproved(entry.item, callCtx.projectRoot, approved, checked.codeHash)) {
          await terminateMcpClient(client).catch(() => {});
          const healthy = pruneLive(server, entry.item, callCtx.projectRoot);
          if (healthy.length === 0) approvalCache.set(server, { approved: false, hash: null });
          throw new Error(`Server "${server}" needs approval: search with server set to its name.`);
        }
        if (serviceClosed || controller.signal.aborted) {
          await terminateMcpClient(client).catch(() => {});
          throw new Error(serviceClosed ? "Koichi is shutting down." : "starting the server was cancelled");
        }
        clients.set(key, { client, item: entry.item, itemHash: approved, codeHash: checked.codeHash, root: callCtx.projectRoot });
        if (isHttp) startHttpRecheck();
        return { client, itemHash: approved };
      } catch (err) {
        if (controller.signal.reason === APPROVAL_REMOVED) {
          throw new Error(`Server "${server}" needs approval: search with server set to its name.`);
        }
        throw err;
      } finally {
        callerSignal?.removeEventListener("abort", onCallerAbort);
      }
    })();

    starting.set(key, { controller, promise: startPromise });
    try {
      return await startPromise;
    } finally {
      starting.delete(key);
    }
  };

  return {
    refreshApproval,
    approvalNeeded,
    cachedApproval,
    loadRemembered,
    setRemembered,
    liveClientFor,
    dropClient,
    stopServer,
    ensureClient,

    async stopSession(sessionId) {
      const prefix = `${sessionId}\0`;
      const pending = [...starting].filter(([k]) => k.startsWith(prefix)).map(([, s]) => s);
      for (const s of pending) s.controller.abort();
      await Promise.allSettled(pending.map((s) => s.promise));
      const toClose: McpClient[] = [];
      for (const [key, rec] of clients) {
        if (!key.startsWith(prefix)) continue;
        clients.delete(key);
        approvalCache.delete(key.slice(prefix.length));
        toClose.push(rec.client);
      }
      await Promise.allSettled(toClose.map((c) => c.close()));
      if (!hasLiveHttp()) stopHttpRecheck();
      await launcher.stopSession(sessionId);
    },

    async close() {
      serviceClosed = true;
      stopListening();
      stopHttpRecheck();
      const pending = [...starting.values()];
      for (const s of pending) s.controller.abort();
      await Promise.allSettled(pending.map((s) => s.promise));
      const toClose = [...clients.values()].map((rec) => rec.client);
      clients.clear();
      approvalCache.clear();
      await Promise.allSettled(toClose.map((c) => c.close()));
      await launcher.close();
    },
  };
}
