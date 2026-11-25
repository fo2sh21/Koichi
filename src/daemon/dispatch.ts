import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ERROR_CODES } from "../protocol/errors.ts";
import { DeltaParams } from "../protocol/events.ts";
import { METHOD_NOT_FOUND, type ConnectionContext } from "./connection.ts";
import type { Fanout, FanoutSink, SessionResolver } from "./fanout.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import type { Provider } from "../providers/types.ts";
import { interruptTurn, requireSession, startTurn, type SessionDeps } from "./sessions/turns.ts";
import { respondApproval, respondAskUser } from "./sessions/approvals.ts";
import { SessionStore, type SessionRecord } from "./sessions/store.ts";
import { resolveCliLiveOptions } from "../runtime/cli-live.ts";

function toSession(rec: SessionRecord): Record<string, unknown> {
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

export function jsonRpcError(code: number, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export interface DispatcherOptions {
  sessions: SessionStore;
  fanout: Fanout;
  daemonVersion: string;
  capabilities: string[];
  db: Database;
  stateDir: string;
  providerFactory?: () => Provider;
}

export interface Dispatcher {
  readonly daemonVersion: string;
  readonly capabilities: string[];
  handle(method: string, params: unknown, ctx: ConnectionContext): Promise<unknown>;
  publishDelta(sessionId: string, params: unknown): void;
  releaseConnection(connectionId: string): void;
}

export function createDispatcher(opts: DispatcherOptions): Dispatcher {
  const owned = new Map<string, Map<string, Set<number>>>();
  const deps: SessionDeps = {
    db: opts.db,
    sessions: opts.sessions,
    fanout: opts.fanout,
    stateDir: opts.stateDir,
    ...(opts.providerFactory ? { providerFactory: opts.providerFactory } : {}),
  };
  function track(connectionId: string, sessionId: string, subId: number): void {
    let bySession = owned.get(connectionId);
    if (!bySession) {
      bySession = new Map();
      owned.set(connectionId, bySession);
    }
    let set = bySession.get(sessionId);
    if (!set) {
      set = new Set();
      bySession.set(sessionId, set);
    }
    set.add(subId);
  }

  function drop(connectionId: string, sessionId: string): number[] {
    const bySession = owned.get(connectionId);
    if (!bySession) return [];
    const set = bySession.get(sessionId);
    if (!set) return [];
    bySession.delete(sessionId);
    if (bySession.size === 0) owned.delete(connectionId);
    return [...set];
  }

  function sinkFor(ctx: ConnectionContext): FanoutSink {
    return {
      get closed(): boolean {
        return ctx.closed;
      },
      bufferedBytes(): number {
        return ctx.bufferedBytes();
      },
      send(method: string, params: unknown): void {
        ctx.sendNotification(method, params);
      },
      close(): void {
        ctx.close();
      },
    };
  }

  return {
    daemonVersion: opts.daemonVersion,
    capabilities: opts.capabilities,
    async handle(method: string, params: unknown, ctx: ConnectionContext): Promise<unknown> {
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
      if (method === "prompt") {
        const p = params as { sessionId: string; text: string };
        const rec = requireSession(deps, p.sessionId);
        if (rec.turn) throw jsonRpcError(ERROR_CODES.invalid_state, `turn ${rec.turn.runId} is running`);
        const runId = startTurn(deps, p.sessionId, p.text);
        if (!runId) throw jsonRpcError(ERROR_CODES.invalid_state, `prompt produced no turn for session ${p.sessionId}`);
        return { disposition: "started", turnId: runId };
      }
      if (method === "turn.interrupt") {
        const p = params as { sessionId: string };
        interruptTurn(deps, p.sessionId);
        return { sessionId: p.sessionId };
      }
      if (method === "turn.steer") {
        const p = params as { sessionId: string; text: string };
        const rec = requireSession(deps, p.sessionId);
        if (!rec.turn) {
          const runId = startTurn(deps, p.sessionId, p.text);
          if (!runId) throw jsonRpcError(ERROR_CODES.invalid_state, `steer produced no turn for session ${p.sessionId}`);
        } else {
          rec.steerQueue.push(p.text);
        }
        return { sessionId: p.sessionId };
      }
      if (method === "turn.btw") {
        const p = params as { sessionId: string; text: string };
        requireSession(deps, p.sessionId).btwNotes.push(p.text);
        return { sessionId: p.sessionId };
      }
      if (method === "approvals.respond") {
        return respondApproval(
          deps,
          params as { sessionId: string; askId: string; argHash: string; decision: "once" | "run" | "project" | "deny"; reason?: string },
          ctx.connectionId,
        );
      }
      if (method === "askUser.respond") {
        return respondAskUser(deps, params as { sessionId: string; askId: string; answer: string });
      }
      if (method === "sessions.subscribe") {
        const rec = params as { sessionId: string; fromCursor?: number };
        for (const subId of drop(ctx.connectionId, rec.sessionId)) opts.fanout.unsubscribe(subId);
        let sub;
        try {
          sub = opts.fanout.subscribe(rec.sessionId, rec.fromCursor, sinkFor(ctx), ctx.connectionId);
        } catch (e) {
          if ((e as { code?: unknown } | null)?.code === "session_not_found") {
            throw jsonRpcError(ERROR_CODES.not_found, e instanceof Error ? e.message : String(e));
          }
          throw e;
        }
        track(ctx.connectionId, rec.sessionId, sub.subId);
        return { cursor: sub.cursor };
      }
      if (method === "sessions.unsubscribe") {
        const rec = params as { sessionId: string };
        for (const subId of drop(ctx.connectionId, rec.sessionId)) {
          opts.fanout.unsubscribe(subId);
        }
        return { sessionId: rec.sessionId };
      }
      throw Object.assign(new Error(`method not implemented: ${method}`), { code: METHOD_NOT_FOUND });
    },
    publishDelta(sessionId: string, params: unknown): void {
      opts.fanout.publishDelta(sessionId, DeltaParams.parse(params));
    },
    releaseConnection(connectionId: string): void {
      const bySession = owned.get(connectionId);
      owned.delete(connectionId);
      if (!bySession) return;
      for (const set of bySession.values()) {
        for (const subId of set) {
          opts.fanout.unsubscribe(subId);
        }
      }
    },
  };
}
