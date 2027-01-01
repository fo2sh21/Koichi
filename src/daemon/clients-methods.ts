import { ERROR_CODES } from "../protocol/errors.ts";
import { ClientsAddParams, ClientsListParams, ClientsRenameParams, ClientsRevokeParams } from "../protocol/clients.ts";
import { actingProgram } from "../core/person.ts";
import { programKeyName } from "./auth/program-credential.ts";
import { METHOD_NOT_FOUND, type ConnectionContext } from "./connection.ts";
import type { DispatcherOptions } from "./dispatch.ts";
import { isInsideProjects } from "./project-access.ts";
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
  ctx: ConnectionContext,
  opts: DispatcherOptions,
): Promise<unknown> {
  const store = opts.clients;
  if (store === null || store === undefined) {
    throw jsonRpcError(ERROR_CODES.invalid_state, "client auth is off");
  }
  if (ctx.client && ctx.client.projects.length > 0 && (method === "clients.list" || method === "clients.revoke" || method === "clients.rename")) {
    throw jsonRpcError(ERROR_CODES.forbidden_scope, "client administration counts in every folder, and this client is kept to some of them");
  }
  const program = actingProgram(ctx.client);
  if (method === "clients.list") {
    parseOrInvalid(params, (raw) => ClientsListParams.parse(raw), method);
    return { clients: store.list() };
  }
  if (method === "clients.add") {
    const p = parseOrInvalid(params, (raw) => ClientsAddParams.parse(raw), method);
    const caller = ctx.client;
    if (p.actsAsUser === true || p.maxRuns !== undefined) {
      if (!caller || caller.kind !== "human" || !caller.scopes.includes("admin") || caller.projects.length > 0) {
        throw jsonRpcError(
          ERROR_CODES.forbidden_scope,
          "only a person's client with the admin scope and no folder limit can add a connected program",
        );
      }
    }
    if (caller) {
      if (p.kind === "human" && caller.kind !== "human") throw jsonRpcError(ERROR_CODES.forbidden_scope, "an agent may not add a human client");
      if (p.scopes.some((scope) => !caller.scopes.includes(scope))) throw jsonRpcError(ERROR_CODES.forbidden_scope, "a client may not be given scopes you do not have");
      if (caller.projects.length > 0) {
        const projects = p.projects ?? [];
        if (projects.length === 0 || projects.some((project) => !isInsideProjects(project, caller.projects))) {
          throw jsonRpcError(ERROR_CODES.forbidden_scope, "a client may not be given wider project access than your own");
        }
      }
    }
    try {
      const record = store.pair(opts.db, {
        name: p.name,
        kind: p.kind,
        scopes: [...p.scopes],
        ...(p.projects !== undefined ? { projects: [...p.projects] } : {}),
        publicKey: p.publicKey,
        ...(p.actsAsUser !== undefined ? { actsAsUser: p.actsAsUser } : {}),
        ...(p.maxRuns !== undefined ? { maxRuns: p.maxRuns } : {}),
      }, program);
      return { client: record };
    } catch (e) {
      throw mapStoreError(e);
    }
  }
  if (method === "clients.revoke") {
    const p = parseOrInvalid(params, (raw) => ClientsRevokeParams.parse(raw), method);
    const target = store.get(p.client) ?? store.list().find((r) => r.name === p.client);
    let clientId: string;
    try {
      clientId = store.revoke(opts.db, p.client, program);
    } catch (e) {
      throw mapStoreError(e);
    }
    if (target?.kind === "agent" && target.actsAsUser === true && opts.keyBackend !== undefined) {
      await opts.keyBackend.delete(programKeyName(clientId)).catch(() => undefined);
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
      const record = store.rename(opts.db, p.client, p.name, program);
      return { client: record };
    } catch (e) {
      throw mapStoreError(e);
    }
  }
  throw Object.assign(new Error(`method not implemented: ${method}`), { code: METHOD_NOT_FOUND });
}
