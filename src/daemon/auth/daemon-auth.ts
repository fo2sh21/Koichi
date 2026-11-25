import { appendEvent, startRun } from "../../core/event-log.ts";
import type { SqlDb } from "../../core/sqlite.ts";
import type { AuthedClient, ConnectionAuth, ConnectionContext } from "../connection.ts";
import { CLIENTS_RUN_ID, ClientStore, ensureLocalClient } from "./client-store.ts";
import { loadOrCreateHostIdentity, type HostIdentity } from "./identity.ts";
import { defaultKeyBackend, type KeyBackend } from "./key-store.ts";

export interface DaemonAuthSetup {
  auth: ConnectionAuth;
  clients: ClientStore;
  host: HostIdentity;
}

function ensureClientsRun(db: SqlDb): void {
  const row = db.query("SELECT status FROM runs WHERE id = ?").get(CLIENTS_RUN_ID) as unknown;
  if (row === null) startRun(db, CLIENTS_RUN_ID, { tier: "direct", profile: "coding" });
}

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
      };
    },
    ...(opts.unauthTimeoutMs !== undefined ? { unauthTimeoutMs: opts.unauthTimeoutMs } : {}),
    ...(opts.onAuthenticated ? { onAuthenticated: opts.onAuthenticated } : {}),
  };
  return { auth, clients, host };
}
