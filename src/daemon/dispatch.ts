import { ERROR_CODES } from "../protocol/errors.ts";
import { DeltaParams } from "../protocol/events.ts";
import { METHOD_NOT_FOUND, type ConnectionContext } from "./connection.ts";
import type { Fanout, FanoutSink, SessionResolver } from "./fanout.ts";

export function jsonRpcError(code: number, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export interface DispatcherOptions {
  sessions: SessionResolver;
  fanout: Fanout;
  daemonVersion: string;
  capabilities: string[];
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
