import { appendEvent } from "../../core/event-log.ts";
import type { SqlDb } from "../../core/sqlite.ts";
import type { AuthedClient, ConnectionAuth, ConnectionContext } from "../connection.ts";
import { CLIENTS_RUN_ID, ClientStore, ensureClientsRun, ensureLocalClient } from "./client-store.ts";
import { loadOrCreateHostIdentity, type HostIdentity } from "./identity.ts";
import { defaultKeyBackend, type KeyBackend } from "./key-store.ts";

export interface DaemonAuthSetup {
  auth: ConnectionAuth;
  clients: ClientStore;
  host: HostIdentity;
  backend: KeyBackend;
}

export const MAX_AUTH_FAILURE_EVENTS = 100;

export async function setupDaemonAuth(opts: {
  stateDir: string;
  db: SqlDb;
  keyBackend?: KeyBackend;
  unauthTimeoutMs?: number;
  onAuthenticated?: (client: AuthedClient, ctx: ConnectionContext) => void;
}): Promise<DaemonAuthSetup> {
  const backend = opts.keyBackend ?? (await defaultKeyBackend());
  const host = await loadOrCreateHostIdentity(opts.stateDir, backend);
  const loaded = ClientStore.load(opts.stateDir, opts.db);
  if (loaded.rejected.length > 0) {
    ensureClientsRun(opts.db);
    for (const r of loaded.rejected) {
      appendEvent(opts.db, CLIENTS_RUN_ID, "client.rejected", { clientId: r.clientId, name: r.name }, { actor: "kernel" });
    }
  }
  await ensureLocalClient(opts.stateDir, opts.db, backend, host);
  const clients = ClientStore.load(opts.stateDir, opts.db).store;
  let authFailuresLogged = 0;
  const auth: ConnectionAuth = {
    host: { daemonId: host.daemonId, publicKey: host.publicKey, privateKey: host.privateKey, fingerprint: host.fingerprint },
    lookup: (clientId: string) => {
      const r = clients.get(clientId);
      if (!r) return null;
      return {
        clientId: r.clientId,
        name: r.name,
        kind: r.kind,
        scopes: [...r.scopes],
        projects: [...r.projects],
        publicKey: r.publicKey,
        ...(r.actsAsUser === true ? { actsAsUser: true as const } : {}),
        ...(r.maxRuns !== undefined ? { maxRuns: r.maxRuns } : {}),
      };
    },
    onAuthFailed: (clientId, reason) => {
      // Unauthenticated callers reach this, so the cap keeps them from growing the log without bound.
      if (authFailuresLogged >= MAX_AUTH_FAILURE_EVENTS) return;
      authFailuresLogged += 1;
      ensureClientsRun(opts.db);
      appendEvent(opts.db, CLIENTS_RUN_ID, "client.auth_failed", { clientId, reason }, { actor: "kernel" });
    },
    ...(opts.unauthTimeoutMs !== undefined ? { unauthTimeoutMs: opts.unauthTimeoutMs } : {}),
    ...(opts.onAuthenticated ? { onAuthenticated: opts.onAuthenticated } : {}),
  };
  return { auth, clients, host, backend };
}
