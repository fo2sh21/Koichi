import { ERROR_CODES } from "../protocol/errors.ts";
import { ClientsAddParams, ClientsListParams, ClientsRenameParams, ClientsRevokeParams } from "../protocol/clients.ts";
import { METHOD_NOT_FOUND, type ConnectionContext } from "./connection.ts";
import type { DispatcherOptions } from "./dispatch.ts";
import { jsonRpcError } from "./sessions/errors.ts";

function parseOrInvalid<T>(value: unknown, parse: (raw: unknown) => T, method: string): T {
  try {
    return parse(value);
  } catch {
    throw jsonRpcError(ERROR_CODES.invalid_params, `invalid params for ${method}`);
  }
}

function mapStoreError(e: unknown): Error {
  const message = e instanceof Error ? e.message : String(e);
  if (message.startsWith("unknown client")) return jsonRpcError(ERROR_CODES.not_found, message);
  return jsonRpcError(ERROR_CODES.invalid_params, message);
}

export async function handleClientsMethod(
  method: string,
  params: unknown,
  _ctx: ConnectionContext,
  opts: DispatcherOptions,
): Promise<unknown> {
  const store = opts.clients;
  if (store === null || store === undefined) {
    throw jsonRpcError(ERROR_CODES.invalid_state, "client auth is off");
  }
  if (method === "clients.list") {
    parseOrInvalid(params, (raw) => ClientsListParams.parse(raw), method);
    return { clients: store.list() };
  }
  if (method === "clients.add") {
    const p = parseOrInvalid(params, (raw) => ClientsAddParams.parse(raw), method);
    try {
      const record = store.pair(opts.db, {
        name: p.name,
        kind: p.kind,
        scopes: [...p.scopes],
        ...(p.projects !== undefined ? { projects: [...p.projects] } : {}),
        publicKey: p.publicKey,
      });
      return { client: record };
    } catch (e) {
      throw mapStoreError(e);
    }
  }
  if (method === "clients.revoke") {
    const p = parseOrInvalid(params, (raw) => ClientsRevokeParams.parse(raw), method);
    let clientId: string;
    try {
      clientId = store.revoke(opts.db, p.client);
    } catch (e) {
      throw mapStoreError(e);
    }
    const close = opts.closeClient;
    opts.markClientRevoked?.(clientId);
    if (close !== undefined) {
      setTimeout(() => {
        try {
          close(clientId);
        } catch {}
      }, 0);
    }
    return { clientId };
  }
  if (method === "clients.rename") {
    const p = parseOrInvalid(params, (raw) => ClientsRenameParams.parse(raw), method);
    try {
      const record = store.rename(opts.db, p.client, p.name);
      return { client: record };
    } catch (e) {
      throw mapStoreError(e);
    }
  }
  throw Object.assign(new Error(`method not implemented: ${method}`), { code: METHOD_NOT_FOUND });
}
