import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ERROR_CODES } from "../../protocol/errors.ts";
import { type ConnectionContext, METHOD_NOT_FOUND } from "../connection.ts";
import type { DispatcherOptions } from "../dispatch.ts";
import { requireSession, startTurn, type SessionDeps } from "./turns.ts";
import type { SessionRecord } from "./store.ts";
import { resolveCliLiveOptions } from "../../runtime/cli-live.ts";
import { jsonRpcError } from "./errors.ts";

export function toSession(rec: SessionRecord): Record<string, unknown> {
  return {
    sessionId: rec.sessionId,
    ...(rec.title !== undefined ? { title: rec.title } : {}),
    projectRoot: rec.projectRoot,
    mode: rec.mode,
    ...(rec.model !== undefined ? { model: rec.model } : {}),
    ...(rec.effort !== undefined ? { effort: rec.effort } : {}),
    ...(rec.archived ? { archived: true } : {}),
    turnCount: rec.turnSeq,
    costUsd: rec.costUsd,
  };
}

function modelResolves(deps: SessionDeps, model: string, projectRoot: string): boolean {
  try {
    return resolveCliLiveOptions([model], deps.stateDir, projectRoot).ok;
  } catch {
    return false;
  }
}

const SESSION_METHODS = new Set([
  "sessions.create",
  "sessions.get",
  "sessions.list",
  "sessions.rename",
  "sessions.archive",
  "sessions.unarchive",
  "sessions.delete",
  "sessions.search",
  "sessions.export",
  "sessions.setMode",
  "sessions.setModel",
]);

export function isSessionMethod(method: string): boolean {
  return SESSION_METHODS.has(method);
}

export async function handleSessionMethod(
  method: string,
  params: unknown,
  _ctx: ConnectionContext,
  opts: DispatcherOptions,
  deps: SessionDeps,
): Promise<unknown> {
  if (method === "sessions.create") {
    const p = params as { projectRoot: string; title?: string; mode: "plan" | "build" | "auto"; model?: string; effort?: "low" | "medium" | "high" | "xhigh" };
    if (!isAbsolute(p.projectRoot) || !existsSync(p.projectRoot)) {
      throw jsonRpcError(ERROR_CODES.invalid_params, `projectRoot must be an existing absolute directory: ${p.projectRoot}`);
    }
    const rec = opts.sessions.create({
      projectRoot: p.projectRoot,
      ...(p.title !== undefined ? { title: p.title } : {}),
      mode: p.mode,
      ...(p.model !== undefined ? { model: p.model } : {}),
      ...(p.effort !== undefined ? { effort: p.effort } : {}),
    });
    return { session: toSession(rec) };
  }
  if (method === "sessions.get") {
    const p = params as { sessionId: string };
    return { session: toSession(requireSession(deps, p.sessionId)) };
  }
  if (method === "sessions.list") {
    const p = params as { archived?: boolean; query?: string; limit?: number; before?: string };
    if (p.query !== undefined) {
      throw jsonRpcError(ERROR_CODES.invalid_params, "search is M3.3b");
    }
    const listed = opts.sessions.list({
      ...(p.archived !== undefined ? { archived: p.archived } : {}),
      ...(p.limit !== undefined ? { limit: p.limit } : {}),
      ...(p.before !== undefined ? { before: p.before } : {}),
    });
    return {
      sessions: listed.rows.map(toSession),
      ...(listed.next !== null ? { next: listed.next } : {}),
    };
  }
  if (method === "sessions.rename") {
    const p = params as { sessionId: string; title: string };
    return { session: toSession(opts.sessions.rename(p.sessionId, p.title)) };
  }
  if (method === "sessions.archive") {
    const p = params as { sessionId: string };
    return { session: toSession(opts.sessions.archive(p.sessionId)) };
  }
  if (method === "sessions.unarchive") {
    const p = params as { sessionId: string };
    return { session: toSession(opts.sessions.unarchive(p.sessionId)) };
  }
  if (method === "sessions.delete") {
    const p = params as { sessionId: string };
    return { sessionId: opts.sessions.delete(p.sessionId) };
  }
  if (method === "sessions.search") {
    throw jsonRpcError(ERROR_CODES.invalid_params, "search is M3.3b");
  }
  if (method === "sessions.export") {
    throw jsonRpcError(ERROR_CODES.invalid_params, "export is M3.3b");
  }
  if (method === "sessions.setMode") {
    const p = params as { sessionId: string; mode: "plan" | "build" | "auto" };
    const rec = opts.sessions.setMode(p.sessionId, p.mode);
    return { sessionId: rec.sessionId, mode: rec.mode };
  }
  if (method === "sessions.setModel") {
    const p = params as { sessionId: string; model: string; effort?: "low" | "medium" | "high" | "xhigh" };
    const before = requireSession(deps, p.sessionId);
    if (!modelResolves(deps, p.model, before.projectRoot)) {
      throw jsonRpcError(ERROR_CODES.invalid_params, `model does not resolve: ${p.model}`);
    }
    const rec = opts.sessions.setModel(p.sessionId, p.model, p.effort);
    return {
      sessionId: rec.sessionId,
      model: rec.model,
      ...(rec.effort !== undefined ? { effort: rec.effort } : {}),
    };
  }
  throw Object.assign(new Error(`method not implemented: ${method}`), { code: METHOD_NOT_FOUND });
}
