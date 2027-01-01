import { trustFolder } from "../config/folder-trust.ts";
import { appendEvent } from "../core/event-log.ts";
import { actingProgram, countsAsPerson } from "../core/person.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import { FoldersAddParams } from "../protocol/files.ts";
import { ERROR_CODES } from "../protocol/errors.ts";
import type { ConnectionContext } from "./connection.ts";
import { canonicalProjectDir, isInsideProjects } from "./project-access.ts";
import { jsonRpcError } from "./sessions/errors.ts";
import type { SessionStore } from "./sessions/store.ts";

export interface FoldersMethodsOptions {
  stateDir: string;
  db: Database;
  sessions: SessionStore;
}

export function handleFoldersMethod(
  method: string,
  params: unknown,
  ctx: ConnectionContext,
  opts: FoldersMethodsOptions,
): unknown {
  if (method !== "folders.add") {
    throw jsonRpcError(ERROR_CODES.method_not_found, `method not implemented: ${method}`);
  }
  const parsed = FoldersAddParams.safeParse(params);
  if (!parsed.success) throw jsonRpcError(ERROR_CODES.invalid_params, "invalid params for folders.add");
  const client = ctx.client;
  if (!client || !countsAsPerson(client)) {
    throw jsonRpcError(ERROR_CODES.forbidden_scope, "only a person's client can trust a folder");
  }
  if (!client.scopes.includes("admin")) {
    throw jsonRpcError(ERROR_CODES.forbidden_scope, "trusting a folder requires scope \"admin\"");
  }
  const p = parsed.data;
  if (!opts.sessions.get(p.sessionId)) throw jsonRpcError(ERROR_CODES.not_found, `unknown session: ${p.sessionId}`);
  const root = canonicalProjectDir(p.path);
  if (root === null) throw jsonRpcError(ERROR_CODES.invalid_params, `not a folder: ${p.path}`);
  if (client.projects.length > 0 && !isInsideProjects(root, client.projects)) {
    throw jsonRpcError(ERROR_CODES.forbidden_scope, `folder ${p.path} is outside this client's projects`);
  }
  try {
    trustFolder(opts.stateDir, root);
  } catch (e) {
    throw jsonRpcError(ERROR_CODES.invalid_state, e instanceof Error ? e.message : String(e));
  }
  const program = actingProgram(client);
  appendEvent(opts.db, p.sessionId, "folder.trusted", { path: root, ...(program !== undefined ? { program } : {}) }, { actor: "user" });
  return { sessionId: p.sessionId, folders: [root] };
}
