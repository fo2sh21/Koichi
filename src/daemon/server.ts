import type { ToolCatalog } from "../tools/catalog.ts";
import { join } from "node:path";
import { closeIndexServices } from "../index/services.ts";
import { closeLanguageServers } from "../index/lsp/manager.ts";
import { closeWorkspaceWatchers } from "../core/store/watcher.ts";
import { openLog } from "../core/event-log.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import { defaultStateDir } from "../core/state-dir.ts";
import type { Connection } from "./connection.ts";
import { createConnection } from "./connection.ts";
import { createDispatcher } from "./dispatch.ts";
import type { OutsideItemSource } from "./outside-methods.ts";
import { resolveDaemonEndpoint } from "./endpoint.ts";
import { Fanout } from "./fanout.ts";
import type { Provider } from "../providers/types.ts";
import { acquireDaemonLock, type DaemonLock } from "./lock.ts";
import { createStdioChannel, listenDaemon, type Channel, type DaemonListener } from "./transport.ts";
import { SessionStore } from "./sessions/store.ts";
import { recoverRestoreJournals } from "../core/store/restore-startup.ts";
import { recoverSessions } from "./sessions/recovery.ts";
import { stopAllTurns } from "./sessions/turns.ts";
import { stopAllGraphRuns } from "./runs-methods.ts";
import { setupDaemonAuth, type DaemonAuthSetup } from "./auth/daemon-auth.ts";
import type { ClientStore } from "./auth/client-store.ts";
import type { KeyBackend } from "./auth/key-store.ts";

export const DAEMON_VERSION = "0.1.0";
export const DAEMON_CAPABILITIES = ["event.replay", "delta"];

export interface DaemonOptions {
  stateDir?: string;
  db?: Database;
  dbPath?: string;
  stdio?: boolean;
  idleExitMs?: number;
  daemonVersion?: string;
  capabilities?: string[];
  pollMs?: number;
  providerFactory?: () => Provider;
  catalog: ToolCatalog;
  outsideItems?: OutsideItemSource;
  requireAuth?: boolean;
  keyBackend?: KeyBackend;
  unauthTimeoutMs?: number;
}

export interface Daemon {
  readonly endpoint: string;
  readonly sessions: SessionStore;
  readonly clients: ClientStore | null;
  closeClient(clientId: string): void;
  close(): Promise<void>;
  waitClosed(): Promise<void>;
}

export async function startDaemon(opts: DaemonOptions): Promise<Daemon> {
  const stateDir = opts.stateDir ?? defaultStateDir();
  const ownedDb = opts.db === undefined;
  const db = opts.db ?? openLog(opts.dbPath ?? join(stateDir, "harness.db"));
  const daemonVersion = opts.daemonVersion ?? DAEMON_VERSION;
  const capabilities = opts.capabilities ?? DAEMON_CAPABILITIES;
  const stdio = opts.stdio ?? false;

  const catalog = opts.catalog;
  const sessions = new SessionStore(db);
  const fanout = new Fanout({ db, sessions, pollMs: opts.pollMs });
  try {
    recoverRestoreJournals(db, stateDir);
  } catch (e) {
    console.error(`restore recovery failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  recoverSessions({
    db,
    sessions,
    fanout,
    stateDir,
    catalog,
    ...(opts.providerFactory ? { providerFactory: opts.providerFactory } : {}),
  });
  const dispatcher = createDispatcher({
    sessions,
    fanout,
    daemonVersion,
    capabilities,
    db,
    stateDir,
    catalog,
    ...(opts.providerFactory ? { providerFactory: opts.providerFactory } : {}),
    ...(opts.outsideItems ? { outsideItems: opts.outsideItems } : {}),
    get clients() {
      return daemonAuth ? daemonAuth.clients : null;
    },
    get keyBackend() {
      return daemonAuth ? daemonAuth.backend : undefined;
    },
    closeClient: (clientId: string) => closeClient(clientId),
  });

  let lock: DaemonLock | null = null;
  let listener: DaemonListener | null = null;
  let endpoint: string;
  const openCount = { n: 0 };
  let lastActivity = Date.now();
  let shutdown: (() => Promise<void>) | null = null;
  const waiters: Array<() => void> = [];
  const connsById = new Map<string, Connection>();
  const connsByClient = new Map<string, Set<Connection>>();
  let daemonAuth: DaemonAuthSetup | null = null;
  if (opts.requireAuth ?? true) {
    daemonAuth = await setupDaemonAuth({
      stateDir,
      db,
      ...(opts.keyBackend ? { keyBackend: opts.keyBackend } : {}),
      ...(opts.unauthTimeoutMs !== undefined ? { unauthTimeoutMs: opts.unauthTimeoutMs } : {}),
      onAuthenticated: (client, ctx) => {
        const conn = connsById.get(ctx.connectionId);
        if (!conn) return;
        let set = connsByClient.get(client.clientId);
        if (!set) {
          set = new Set();
          connsByClient.set(client.clientId, set);
        }
        set.add(conn);
      },
    });
  }
  if (stdio) {
    endpoint = "stdio";
  } else {
    endpoint = resolveDaemonEndpoint(stateDir);
  }

  const channels = new Set<Channel>();
  function handleChannel(ch: Channel): void {
    channels.add(ch);
    ch.onClose(() => channels.delete(ch));
    openCount.n++;
    const conn = createConnection(ch, {
      daemonVersion,
      capabilities,
      ...(daemonAuth ? { auth: daemonAuth.auth } : {}),
      channel: stdio ? "stdio" : "pipe",
      onRequest: (method, params, ctx) => dispatcher.handle(method, params, ctx),
      onClose: () => {
        dispatcher.releaseConnection(conn.connectionId);
        connsById.delete(conn.connectionId);
        for (const [clientId, set] of connsByClient) {
          set.delete(conn);
          if (set.size === 0) connsByClient.delete(clientId);
        }
        openCount.n--;
        lastActivity = Date.now();
      },
    });
    connsById.set(conn.connectionId, conn);
  }

  function closeClient(clientId: string): void {
    const set = connsByClient.get(clientId);
    if (!set) return;
    for (const conn of [...set]) {
      try {
        conn.close();
      } catch {}
    }
    connsByClient.delete(clientId);
  }

  async function doShutdown(): Promise<void> {
    if (!shutdown) return;
    const run = shutdown;
    shutdown = null;
    await run();
  }

  if (stdio) {
    lock = acquireDaemonLock(stateDir, endpoint);
    const channel = createStdioChannel();
    channel.onClose(() => {
      void doShutdown();
    });
    handleChannel(channel);
  } else {
    lock = acquireDaemonLock(stateDir, endpoint);
    try {
      listener = await listenDaemon(endpoint);
    } catch (e) {
      lock.release();
      if (ownedDb) db.close();
      throw e;
    }
    listener.onConnection(handleChannel);
  }

  let idleTimer: ReturnType<typeof setInterval> | null = null;
  if (opts.idleExitMs !== undefined && !stdio) {
    const idleExitMs = opts.idleExitMs;
    idleTimer = setInterval(() => {
      if (openCount.n === 0 && sessions.activeTurnCount() === 0 && Date.now() - lastActivity > idleExitMs) {
        void doShutdown();
      }
    }, Math.min(1000, Math.max(50, idleExitMs)));
  }

  let done = false;
  shutdown = async (): Promise<void> => {
    if (done) return;
    done = true;
    if (idleTimer) clearInterval(idleTimer);
    await stopAllTurns(sessions, 5000);
    await stopAllGraphRuns(db, 5000);
    await dispatcher.close().catch(() => undefined);
    await closeIndexServices().catch(() => undefined);
    await closeLanguageServers().catch(() => undefined);
    closeWorkspaceWatchers();
    fanout.close();
    for (const ch of [...channels]) {
      try {
        ch.close();
      } catch {}
    }
    if (listener) await listener.close();
    lock?.release();
    if (ownedDb) {
      try {
        db.close();
      } catch {}
    }
    for (const w of waiters.splice(0)) w();
  };

  return {
    endpoint,
    sessions,
    clients: daemonAuth ? daemonAuth.clients : null,
    closeClient,
    close: () => doShutdown(),
    waitClosed: () =>
      new Promise<void>((resolve) => {
        if (done) {
          resolve();
          return;
        }
        waiters.push(resolve);
      }),
  };
}
