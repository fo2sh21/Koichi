import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ERROR_CODES } from "../../protocol/errors.ts";
import { type ConnectionContext, METHOD_NOT_FOUND } from "../connection.ts";
import type { DispatcherOptions } from "../dispatch.ts";
import { isInsideProjects, canonicalProjectDir } from "../project-access.ts";
import { requireSession, startTurn, type SessionDeps } from "./turns.ts";
import { handleSlashCommand, runRewind, SLASH_COMMANDS } from "./commands.ts";
import { buildSessionExport, EXPORT_CHUNK_SIZE, EXPORT_MAX_BYTES, streamSessionExport } from "./export.ts";
import { searchSessions, validateSearchQuery } from "../../core/session-search.ts";
import { sessionTurnRuns, sessionUsage } from "../../core/session-projections.ts";
import type { SessionRecord } from "./store.ts";
import { resolveCliLiveOptions } from "../../runtime/cli-live.ts";
import { jsonRpcError } from "./errors.ts";
import { listModels } from "../models-list.ts";

export function requireApproveScope(ctx: ConnectionContext): void {
  if (ctx.client && !ctx.client.scopes.includes("approve")) {
    throw jsonRpcError(ERROR_CODES.forbidden_scope, `auto sessions require scope "approve"`);
  }
}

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
    unread: rec.lastTurnEnd > rec.lastRead,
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
  "session.read",
  "commands.list",
  "models.list",
  "usage.get",
  "rewind.list",
  "rewind.apply",
  "sessions.setMode",
  "sessions.setModel",
]);

export function isSessionMethod(method: string): boolean {
  return SESSION_METHODS.has(method);
}

export async function handleSessionMethod(
  method: string,
  params: unknown,
  ctx: ConnectionContext,
  opts: DispatcherOptions,
  deps: SessionDeps,
): Promise<unknown> {
  if (method === "sessions.create") {
    const p = params as { projectRoot: string; title?: string; mode: "plan" | "build" | "smart" | "auto"; model?: string; effort?: "low" | "medium" | "high" | "xhigh" };
    if (p.mode === "auto") requireApproveScope(ctx);
    if (!isAbsolute(p.projectRoot) || !existsSync(p.projectRoot)) {
      throw jsonRpcError(ERROR_CODES.invalid_params, `projectRoot must be an existing absolute directory: ${p.projectRoot}`);
    }
    const canonical = canonicalProjectDir(p.projectRoot);
    if (!canonical) {
      throw jsonRpcError(ERROR_CODES.invalid_params, `projectRoot must be an existing absolute directory: ${p.projectRoot}`);
    }
    const rec = opts.sessions.create({
      projectRoot: canonical,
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
    const projects = ctx.client?.projects;
    const rows =
      !projects || projects.length === 0 ? listed.rows : listed.rows.filter((r) => isInsideProjects(r.projectRoot, projects));
    return {
      sessions: rows.map(toSession),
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
    const p = params as { query: string; limit?: number };
    let q: string;
    try {
      q = validateSearchQuery(p.query);
    } catch (e) {
      throw jsonRpcError(ERROR_CODES.invalid_params, e instanceof Error ? e.message : String(e));
    }
    try {
      const hits = searchSessions(deps.db, q, p.limit ?? 50);
      const projects = ctx.client?.projects;
      if (!projects || projects.length === 0) return { hits };
      return {
        hits: hits.filter((h) => {
          const session = deps.sessions.get(h.sessionId);
          return session !== null && isInsideProjects(session.projectRoot, projects);
        }),
      };
    } catch (e) {
      throw jsonRpcError(ERROR_CODES.invalid_params, e instanceof Error ? e.message : String(e));
    }
  }
  if (method === "sessions.export") {
    const p = params as { sessionId: string; format: "markdown" | "jsonl"; chunkSize?: number };
    const chunkSize = p.chunkSize ?? EXPORT_CHUNK_SIZE;
    if (!Number.isInteger(chunkSize) || chunkSize < 1 || chunkSize > EXPORT_MAX_BYTES) {
      throw jsonRpcError(ERROR_CODES.invalid_params, "chunkSize must be between 1 and 52428800");
    }
    const payloadText = buildSessionExport(deps.db, p.sessionId, p.format);
    const exportId = `export-${randomBytes(8).toString("hex")}`;
    const db = deps.db;
    const send = (m: string, q: unknown): void => ctx.sendNotification(m, q);
    const isClosed = (): boolean => ctx.closed;
    const bufferedBytes = (): number => ctx.bufferedBytes();
    const streamFormat = p.format;
    const streamSession = p.sessionId;
    setTimeout(() => {
      void streamSessionExport({ db, send, isClosed, bufferedBytes, chunkSize }, streamSession, streamFormat, exportId, payloadText).catch(
        () => undefined,
      );
    }, 0);
    return { sessionId: p.sessionId, exportId };
  }
  if (method === "session.read") {
    const p = params as { sessionId: string };
    const rec = opts.sessions.markRead(p.sessionId, "user");
    return { sessionId: p.sessionId, unread: rec.lastTurnEnd > rec.lastRead };
  }
  if (method === "commands.list") {
    return { commands: SLASH_COMMANDS };
  }
  if (method === "models.list") {
    const p = params as { projectRoot?: string };
    return listModels(deps.stateDir, p.projectRoot ?? process.cwd());
  }
  if (method === "usage.get") {
    const p = params as { sessionId: string };
    requireSession(deps, p.sessionId);
    const u = sessionUsage(deps.db, p.sessionId);
    return {
      sessionId: p.sessionId,
      tokens: { input: u.input, output: u.output, total: u.input + u.output },
      cost: { amount: u.cost, currency: "USD" },
    };
  }
  if (method === "rewind.list") {
    const p = params as { sessionId: string };
    requireSession(deps, p.sessionId);
    const runs = opts.sessions.runIds(p.sessionId);
    if (runs.length === 0) return { sessionId: p.sessionId, checkpoints: [] };
    const turnByRun = new Map(sessionTurnRuns(deps.db, p.sessionId).map((t) => [t.runId, t.turn] as const));
    const placeholders = runs.map(() => "?").join(",");
    const rows = deps.db
      .query(
        `SELECT c.id, c.run_id, c.label, e.ts, e.seq FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.run_id IN (${placeholders}) ORDER BY c.id DESC`,
      )
      .all(...runs) as { id: number; run_id: string; label: string | null; ts: string; seq: number }[];
    const checkpoints = rows
      .filter((r) => !(r.label ?? "").startsWith("PRE_RESTORE_"))
      .map((r) => {
        if (r.label === "PRE_TURN") {
          const turn = turnByRun.get(r.run_id);
          return {
            checkpointId: String(r.id),
            turnId: r.run_id,
            at: r.ts,
            label: turn !== undefined ? `turn ${turn} start` : "turn start",
          };
        }
        if (r.label === "PRE_EXEC") {
          try {
            const toolRow = deps.db
              .query(
                "SELECT payload FROM events WHERE run_id = ? AND seq < ? AND kind IN ('tool.approved', 'tool.proposed') ORDER BY seq DESC LIMIT 1",
              )
              .get(r.run_id, r.seq) as { payload: string } | null;
            if (toolRow) {
              const rec = JSON.parse(toolRow.payload) as { tool?: unknown; args?: unknown };
              if (typeof rec.tool === "string") {
                const args = (rec.args ?? {}) as Record<string, unknown>;
                const path = typeof args["path"] === "string" ? (args["path"] as string) : null;
                return {
                  checkpointId: String(r.id),
                  turnId: r.run_id,
                  at: r.ts,
                  label: path ? `${rec.tool} ${path}` : rec.tool,
                };
              }
            }
          } catch {}
        }
        return {
          checkpointId: String(r.id),
          turnId: r.run_id,
          at: r.ts,
          ...(r.label ? { label: r.label } : {}),
        };
      });
    return { sessionId: p.sessionId, checkpoints };
  }
  if (method === "rewind.apply") {
    const p = params as { sessionId: string; checkpointId: string; force?: boolean; humanApprovalId?: string };
    if (p.force === true) requireApproveScope(ctx);
    await runRewind(deps, p.sessionId, p.checkpointId, {
      ...(p.force !== undefined ? { force: p.force } : {}),
      ...(p.humanApprovalId !== undefined ? { humanApprovalId: p.humanApprovalId } : {}),
    });
    return { sessionId: p.sessionId, checkpointId: p.checkpointId };
  }
  if (method === "sessions.setMode") {
    const p = params as { sessionId: string; mode: "plan" | "build" | "smart" | "auto" };
    if (p.mode === "auto") requireApproveScope(ctx);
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
