import type { ToolCatalog } from "../tools/catalog.ts";
import { ERROR_CODES } from "../protocol/errors.ts";
import { DeltaParams } from "../protocol/events.ts";
import { METHOD_NOT_FOUND, type ConnectionContext } from "./connection.ts";
import type { Fanout, FanoutSink, SessionResolver } from "./fanout.ts";
import { actingProgram } from "../core/person.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import type { Provider } from "../providers/types.ts";
import { interruptTurn, requireSession, startTurn, type SessionDeps } from "./sessions/turns.ts";
import { stopSessionHookWork, waitProjectSettleJanitors, waitSessionNotifies } from "./sessions/hook-turns.ts";
import { respondApproval, respondAskUser } from "./sessions/approvals.ts";
import { listHeld, respondHeld } from "./sessions/held.ts";
import type { HeldRespondParams } from "../protocol/held.ts";
import { SessionStore } from "./sessions/store.ts";
import { promptOrigin } from "./sessions/provenance.ts";
import { handleSessionMethod, isSessionMethod } from "./sessions/methods.ts";
import { handleSlashCommand, isSlashCommand } from "./sessions/commands.ts";
import { jsonRpcError } from "./sessions/errors.ts";
import type { ClientStore } from "./auth/client-store.ts";
import type { KeyBackend } from "./auth/key-store.ts";
import { handleClientsMethod } from "./clients-methods.ts";
import { handleFoldersMethod } from "./folders-methods.ts";
import { OutsideApprovals } from "../outside/approvals.ts";
import { OutsideLauncher } from "../outside/launch.ts";
import { stopServersByName } from "../index/lsp/manager.ts";
import { handleOutsideMethod, type OutsideItemSource } from "./outside-methods.ts";
import { handleSkillsMethod } from "./skills-methods.ts";
import { assertProjectAccess } from "./project-access.ts";
import { handleDiffGet } from "./diff.ts";
import { handleFilesRead } from "./files-read.ts";
import { handleFilesWrite } from "./files-write.ts";
import { closeAllRunMcpSets, countActiveGraphRuns, handleRunsMethod } from "./runs-methods.ts";
import { activeTurnCount, assertRunLimit } from "./run-limit.ts";

export { jsonRpcError } from "./sessions/errors.ts";

export interface DispatcherOptions {
  sessions: SessionStore;
  fanout: Fanout;
  daemonVersion: string;
  capabilities: string[];
  db: Database;
  stateDir: string;
  providerFactory?: () => Provider;
  catalog: ToolCatalog;
  outsideItems?: OutsideItemSource;
  clients?: ClientStore | null;
  keyBackend?: KeyBackend;
  closeClient?: (clientId: string) => void;
  markClientRevoked?: (clientId: string) => void;
}

export interface Dispatcher {
  readonly daemonVersion: string;
  readonly capabilities: string[];
  handle(method: string, params: unknown, ctx: ConnectionContext): Promise<unknown>;
  publishDelta(sessionId: string, params: unknown): void;
  releaseConnection(connectionId: string): void;
  close(): Promise<void>;
}

export function createDispatcher(opts: DispatcherOptions): Dispatcher {
  const owned = new Map<string, Map<string, Set<number>>>();
  const revokedClients = new Set<string>();
  const outsideApprovals = new OutsideApprovals(opts.stateDir);
  const outsideLauncher = new OutsideLauncher({ stateDir: opts.stateDir, approvals: outsideApprovals });
  function markClientRevoked(clientId: string): void {
    revokedClients.add(clientId);
  }
  const deps: SessionDeps = {
    db: opts.db,
    sessions: opts.sessions,
    fanout: opts.fanout,
    stateDir: opts.stateDir,
    catalog: opts.catalog,
    ...(opts.outsideItems ? { outsideItems: opts.outsideItems } : {}),
    outsideApprovals,
    outsideLauncher,
    ...(opts.providerFactory ? { providerFactory: opts.providerFactory } : {}),
  };
  function assertStartAllowed(ctx: ConnectionContext): void {
    const client = ctx.client;
    if (client?.maxRuns === undefined) return;
    assertRunLimit(client, activeTurnCount(opts.sessions, client.clientId) + countActiveGraphRuns(opts.db, client.clientId));
  }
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
      const caller = ctx.client?.clientId;
      if (caller !== undefined && revokedClients.has(caller)) {
        throw jsonRpcError(ERROR_CODES.unauthorized, "client revoked");
      }
      if (method.startsWith("clients.")) {
        return handleClientsMethod(method, params, ctx, { ...opts, markClientRevoked });
      }
      assertProjectAccess(method, params, ctx, deps);
      if (method === "folders.add") {
        return handleFoldersMethod(method, params, ctx, { stateDir: opts.stateDir, db: opts.db, sessions: opts.sessions });
      }
      if (method.startsWith("skills.")) {
        return handleSkillsMethod(method, params, ctx, { stateDir: opts.stateDir, catalog: opts.catalog, db: opts.db, sessions: opts.sessions });
      }
      if (method.startsWith("outside.")) {
        const res = handleOutsideMethod(method, params, ctx, {
          approvals: outsideApprovals,
          stateDir: opts.stateDir,
          ...(opts.outsideItems ? { outsideItems: opts.outsideItems } : {}),
        });
        if (method === "outside.remove") {
          const p = params as { kind?: unknown; name?: unknown } | undefined;
          if (p?.kind === "language-server" && typeof p.name === "string") {
            await stopServersByName(p.name, "revoked");
          }
        }
        return res;
      }
      if (method === "files.write") {
        const p = params as { sessionId?: string; projectRoot?: string };
        const projectRoot =
          (typeof p.sessionId === "string" ? opts.sessions.get(p.sessionId)?.projectRoot : undefined) ??
          (typeof p.projectRoot === "string" ? p.projectRoot : undefined);
        if (projectRoot !== undefined) await waitProjectSettleJanitors(opts.sessions, projectRoot);
        return handleFilesWrite(params, ctx, deps, opts);
      }
      if (method.startsWith("files.")) return handleFilesRead(method, params, ctx, deps, opts);
      if (method === "diff.get") return handleDiffGet(params, deps);
      if (method.startsWith("runs.")) return handleRunsMethod(method, params, ctx, opts, { outsideApprovals, outsideLauncher });
      if (isSessionMethod(method)) return handleSessionMethod(method, params, ctx, opts, deps);
      if (method === "prompt") {
        const p = params as { sessionId: string; text: string };
        const initial = requireSession(deps, p.sessionId);
        await waitProjectSettleJanitors(opts.sessions, initial.projectRoot);
        const program = actingProgram(ctx.client);
        if (p.text.startsWith("//")) {
          const rec = requireSession(deps, p.sessionId);
          if (rec.turn) throw jsonRpcError(ERROR_CODES.invalid_state, `turn ${rec.turn.runId} is running`);
          assertStartAllowed(ctx);
          const runId = startTurn(deps, p.sessionId, p.text.slice(1), promptOrigin(ctx), undefined, program, ctx.client?.clientId);
          if (!runId) throw jsonRpcError(ERROR_CODES.invalid_state, `prompt produced no turn for session ${p.sessionId}`);
          return { disposition: "started", turnId: runId };
        }
        if (isSlashCommand(p.text)) {
          const out = await handleSlashCommand(deps, p.sessionId, p.text, ctx);
          if (out.skillCall) {
            const { undoLift, ...skillCall } = out.skillCall;
            let runId: string | null = null;
            try {
              assertStartAllowed(ctx);
              runId = startTurn(deps, p.sessionId, p.text, promptOrigin(ctx), skillCall, program, ctx.client?.clientId);
            } finally {
              if (!runId) undoLift?.();
            }
            if (!runId) throw jsonRpcError(ERROR_CODES.invalid_state, `skill call produced no turn for session ${p.sessionId}`);
            return { disposition: "started", turnId: runId };
          }
          return { disposition: "handled" };
        }
        const rec = requireSession(deps, p.sessionId);
        if (rec.turn) throw jsonRpcError(ERROR_CODES.invalid_state, `turn ${rec.turn.runId} is running`);
        assertStartAllowed(ctx);
        const runId = startTurn(deps, p.sessionId, p.text, promptOrigin(ctx), undefined, program, ctx.client?.clientId);
        if (!runId) throw jsonRpcError(ERROR_CODES.invalid_state, `prompt produced no turn for session ${p.sessionId}`);
        return { disposition: "started", turnId: runId };
      }
      if (method === "turn.interrupt") {
        const p = params as { sessionId: string };
        interruptTurn(deps, p.sessionId, actingProgram(ctx.client));
        return { sessionId: p.sessionId };
      }
      if (method === "turn.steer") {
        const p = params as { sessionId: string; text: string };
        let rec = requireSession(deps, p.sessionId);
        if (!rec.turn) {
          await waitProjectSettleJanitors(opts.sessions, rec.projectRoot);
          rec = requireSession(deps, p.sessionId);
        }
        const program = actingProgram(ctx.client);
        if (!rec.turn) {
          assertStartAllowed(ctx);
          const runId = startTurn(deps, p.sessionId, p.text, promptOrigin(ctx), undefined, program, ctx.client?.clientId);
          if (!runId) throw jsonRpcError(ERROR_CODES.invalid_state, `steer produced no turn for session ${p.sessionId}`);
          return { sessionId: p.sessionId, disposition: "started", turnId: runId };
        }
        if (p.text.trim().length > 0) {
          rec.steerQueue.push({ text: p.text, origin: promptOrigin(ctx), ...(program !== undefined ? { program } : {}) });
        }
        return { sessionId: p.sessionId, disposition: "steered", turnId: rec.turn.runId };
      }
      if (method === "turn.btw") {
        const p = params as { sessionId: string; text: string };
        const program = actingProgram(ctx.client);
        requireSession(deps, p.sessionId).btwNotes.push({ text: p.text, origin: promptOrigin(ctx), ...(program !== undefined ? { program } : {}) });
        return { sessionId: p.sessionId };
      }
      if (method === "approvals.respond") {
        const p = params as { sessionId: string; askId: string; argHash: string; decision: "once" | "run" | "session" | "session_grant" | "project" | "always" | "deny"; reason?: string; via?: string; autoApprovedBy?: "exec-policy" };
        const initial = requireSession(deps, p.sessionId);
        await waitProjectSettleJanitors(opts.sessions, initial.projectRoot);
        requireSession(deps, p.sessionId);
        return respondApproval(deps, p, ctx);
      }
      if (method === "held.list") return listHeld(deps, params as { sessionId: string });
      if (method === "held.respond") {
        const p = params as HeldRespondParams;
        const initial = requireSession(deps, p.sessionId);
        await waitProjectSettleJanitors(opts.sessions, initial.projectRoot);
        requireSession(deps, p.sessionId);
        return respondHeld(deps, p, ctx);
      }
      if (method === "askUser.respond") {
        const p = params as { sessionId: string; askId: string; answer: string; via?: string };
        const initial = requireSession(deps, p.sessionId);
        await waitProjectSettleJanitors(opts.sessions, initial.projectRoot);
        requireSession(deps, p.sessionId);
        return respondAskUser(deps, p, ctx);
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
        const sessionId = rec.sessionId;
        setTimeout(() => {
          try {
            opts.sessions.markRead(sessionId, "user");
          } catch {}
        }, 0);
        return { cursor: sub.cursor };
      }
      if (method === "hooks.waitNotify") {
        const p = params as { sessionId: string; timeoutMs?: number };
        const rec = requireSession(deps, p.sessionId);
        const timeoutMs = typeof p.timeoutMs === "number" && Number.isFinite(p.timeoutMs) && p.timeoutMs > 0 ? p.timeoutMs : undefined;
        return await waitSessionNotifies(rec, timeoutMs);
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
    async close(): Promise<void> {
      const closing: Promise<void>[] = [outsideLauncher.close(), closeAllRunMcpSets(opts.db)];
      for (const session of opts.sessions.liveSessions()) {
        closing.push(stopSessionHookWork(session));
        const mcp = session.mcp;
        if (!mcp) continue;
        session.mcp = undefined;
        closing.push(mcp.close());
      }
      await Promise.allSettled(closing);
    },
  };
}
