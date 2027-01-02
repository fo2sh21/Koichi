import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { unscrubHomeDir } from "../../core/checkpoint-multipath.ts";
import { actingProgram } from "../../core/person.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import { type ConnectionContext, METHOD_NOT_FOUND } from "../connection.ts";
import type { DispatcherOptions } from "../dispatch.ts";
import { isInsideProjects, canonicalProjectDir, canonicalProjectRoot } from "../project-access.ts";
import { norm } from "../../tools/paths.ts";
import { requireSession, sessionRegistry, startTurn, type SessionDeps } from "./turns.ts";
import { hasActiveSettleJanitor, stopSessionHookWork, stopSessionSettleJanitor, waitProjectSettleJanitors, waitSessionSettling } from "./hook-turns.ts";
import { handleSlashCommand, runRewind, SLASH_COMMANDS, type RewindReport } from "./commands.ts";
import { skillSlashCommands, type SkillSlashCommand } from "./skill-command.ts";
import { checkpointDiff, checkpointPin, rewindList } from "./checkpoint-methods.ts";
import { ledgerConfirm, ledgerList, ledgerRemove } from "./ledger-methods.ts";
import { buildSessionExport, EXPORT_CHUNK_SIZE, EXPORT_MAX_BYTES, streamSessionExport } from "./export.ts";
import { searchSessions, validateSearchQuery } from "../../core/session-search.ts";
import { sessionUsage } from "../../core/session-projections.ts";
import type { SessionRecord } from "./store.ts";
import { resolveCliLiveOptions } from "../../runtime/cli-live.ts";
import { jsonRpcError } from "./errors.ts";
import { listModels } from "../models-list.ts";
import type { ForkParams } from "./fork.ts";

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
    return resolveCliLiveOptions(deps.catalog, [model], deps.stateDir, projectRoot).ok;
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
  "checkpoints.diff",
  "checkpoints.pin",
  "ledger.list",
  "ledger.remove",
  "ledger.confirm",
  "sessions.setMode",
  "sessions.setModel",
  "sessions.fork",
]);

const MAX_COMMANDS_LIST_BYTES = 1024 * 1024;

interface CommandListEntry {
  name: string;
  description: string;
  args?: unknown;
  source: string;
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function fitCommandsList(builtins: readonly CommandListEntry[], skills: readonly SkillSlashCommand[]): CommandListEntry[] {
  const commands: CommandListEntry[] = [...builtins];
  let bytes = jsonBytes({ commands });
  for (const command of skills) {
    const added = jsonBytes(command) + (commands.length > 0 ? 1 : 0);
    if (bytes + added > MAX_COMMANDS_LIST_BYTES) break;
    commands.push(command);
    bytes += added;
  }
  return commands;
}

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
    const p = params as { projectRoot: string; title?: string; mode: "plan" | "build" | "smart" | "auto"; model?: string; effort?: "low" | "medium" | "high" | "xhigh"; attended?: boolean };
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
      ...(p.attended !== undefined ? { attended: p.attended } : {}),
      ...(p.model !== undefined ? { model: p.model } : {}),
      ...(p.effort !== undefined ? { effort: p.effort } : {}),
      ...(actingProgram(ctx.client) !== undefined ? { program: actingProgram(ctx.client) } : {}),
    });
    return { session: toSession(rec) };
  }
  if (method === "sessions.get") {
    const p = params as { sessionId: string };
    return { session: toSession(requireSession(deps, p.sessionId)) };
  }
  if (method === "sessions.list") {
    const p = params as { archived?: boolean; query?: string; projectRoot?: string; limit?: number; before?: string };
    if (p.query !== undefined) {
      throw jsonRpcError(ERROR_CODES.invalid_params, "search is M3.3b");
    }
    const projects = ctx.client?.projects;
    const limited = projects !== undefined && projects.length > 0;
    const wanted = p.projectRoot === undefined ? undefined : canonicalProjectRoot(p.projectRoot) ?? resolve(p.projectRoot);
    const rowMatches = new Map<string, boolean>();
    const match =
      p.projectRoot === undefined && !limited
        ? undefined
        : (raw: string): boolean => {
            const root = unscrubHomeDir(raw);
            const cached = rowMatches.get(root);
            if (cached !== undefined) return cached;
            const canonical = canonicalProjectRoot(root) ?? resolve(root);
            const matched =
              (wanted === undefined || norm(canonical) === norm(wanted)) && (!limited || isInsideProjects(root, projects));
            rowMatches.set(root, matched);
            return matched;
          };
    const listed = opts.sessions.list({
      ...(p.archived !== undefined ? { archived: p.archived } : {}),
      ...(p.limit !== undefined ? { limit: p.limit } : {}),
      ...(p.before !== undefined ? { before: p.before } : {}),
      ...(match !== undefined ? { match } : {}),
    });
    return {
      sessions: listed.rows.map(toSession),
      ...(listed.next !== null ? { next: listed.next } : {}),
    };
  }
  if (method === "sessions.rename") {
    const p = params as { sessionId: string; title: string };
    return { session: toSession(opts.sessions.rename(p.sessionId, p.title, actingProgram(ctx.client))) };
  }
  if (method === "sessions.archive") {
    const p = params as { sessionId: string };
    const existing = deps.sessions.get(p.sessionId);
    const session = opts.sessions.archive(p.sessionId, actingProgram(ctx.client));
    const mcp = session.mcp;
    session.mcp = undefined;
    await Promise.allSettled([
      existing ? stopSessionHookWork(existing) : Promise.resolve(),
      deps.outsideLauncher?.stopSession(p.sessionId) ?? Promise.resolve(),
      mcp?.close() ?? Promise.resolve(),
    ]);
    return { session: toSession(session) };
  }
  if (method === "sessions.unarchive") {
    const p = params as { sessionId: string };
    return { session: toSession(opts.sessions.unarchive(p.sessionId, actingProgram(ctx.client))) };
  }
  if (method === "sessions.delete") {
    const p = params as { sessionId: string };
    const existing = deps.sessions.get(p.sessionId);
    if (existing) await stopSessionHookWork(existing);
    const mcp = existing?.mcp;
    const sessionId = opts.sessions.delete(p.sessionId, actingProgram(ctx.client));
    if (existing) existing.mcp = undefined;
    await Promise.allSettled([
      deps.outsideLauncher?.stopSession(p.sessionId) ?? Promise.resolve(),
      mcp?.close() ?? Promise.resolve(),
    ]);
    return { sessionId };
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
    const payloadText = buildSessionExport(deps.db, p.sessionId, p.format, sessionRegistry(deps, deps.sessions.get(p.sessionId)));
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
    const p = params as { projectRoot?: string; sessionId?: string };
    const earlySession = p.projectRoot === undefined && p.sessionId !== undefined ? requireSession(deps, p.sessionId) : null;
    const rawRoot = p.projectRoot ?? earlySession?.projectRoot;
    const root = rawRoot !== undefined ? canonicalProjectDir(rawRoot) : null;
    if (rawRoot !== undefined && root === null) throw jsonRpcError(ERROR_CODES.invalid_params, "not a folder");
    const projects = ctx.client?.projects ?? [];
    if (root !== null && projects.length > 0 && !isInsideProjects(root, projects)) {
      throw jsonRpcError(ERROR_CODES.forbidden_scope, "this client is kept to some folders, and this one is not among them");
    }
    const session = p.sessionId !== undefined ? (earlySession ?? requireSession(deps, p.sessionId)) : null;
    if (session !== null && root !== null && norm(resolve(unscrubHomeDir(session.projectRoot))) !== norm(resolve(root))) {
      throw jsonRpcError(ERROR_CODES.invalid_params, `session ${p.sessionId} is in another folder`);
    }
    const builtinNames = new Set(SLASH_COMMANDS.map((c) => c.name));
    const skills = root !== null ? skillSlashCommands(deps, root, builtinNames, session) : [];
    return { commands: fitCommandsList([...SLASH_COMMANDS], skills) };
  }
  if (method === "models.list") {
    const p = params as { projectRoot?: string };
    const projects = ctx.client?.projects;
    const root =
      typeof p.projectRoot === "string"
        ? p.projectRoot
        : projects && projects.length > 0
          ? projects[0]!
          : process.cwd();
    return listModels(deps.stateDir, root, deps.catalog.knownTools);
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
  if (method === "rewind.list") return rewindList(deps, params as { sessionId: string });
  if (method === "checkpoints.diff") return checkpointDiff(deps, params as { sessionId: string; checkpointId: string });
  if (method === "checkpoints.pin") return checkpointPin(deps, params as { sessionId: string; checkpointId: string; pinned: boolean });
  if (method === "ledger.list") return ledgerList(deps, params as { sessionId: string });
  if (method === "ledger.remove") return ledgerRemove(deps, params as { sessionId: string; id: string }, ctx);
  if (method === "ledger.confirm") return ledgerConfirm(deps, params as { sessionId: string; id: string }, ctx);
  if (method === "rewind.apply") {
    const p = params as {
      sessionId: string;
      checkpointId: string;
      force?: boolean;
      humanApprovalId?: string;
      mode?: "both" | "conversation" | "files";
      keepExternal?: boolean;
    };
    if (p.force === true) requireApproveScope(ctx);
    const report: RewindReport = {};
    await waitProjectSettleJanitors(deps.sessions, requireSession(deps, p.sessionId).projectRoot);
    await runRewind(deps, p.sessionId, p.checkpointId, {
      ...(p.force !== undefined ? { force: p.force } : {}),
      ...(p.humanApprovalId !== undefined ? { humanApprovalId: p.humanApprovalId } : {}),
      ...(p.mode !== undefined ? { mode: p.mode } : {}),
      ...(p.keepExternal !== undefined ? { keepExternal: p.keepExternal } : {}),
      report,
    });
    return {
      sessionId: p.sessionId,
      checkpointId: p.checkpointId,
      ...(report.flags !== undefined ? { flags: report.flags } : {}),
      ...(report.honesty !== undefined ? { honesty: report.honesty } : {}),
      ...(report.prompt !== undefined ? { prompt: report.prompt } : {}),
    };
  }
  if (method === "sessions.fork") {
    const p = params as ForkParams;
    const existing = deps.sessions.get(p.sessionId);
    const { forkSession } = await import("./fork.ts");
    if (existing && hasActiveSettleJanitor(existing)) await waitSessionSettling(existing);
    if (existing && (p.mode ?? "both") === "both") await waitProjectSettleJanitors(deps.sessions, existing.projectRoot);
    return forkSession(deps, ctx, p);
  }
  if (method === "sessions.setMode") {
    const p = params as { sessionId: string; mode: "plan" | "build" | "smart" | "auto" };
    if (p.mode === "auto") requireApproveScope(ctx);
    const existing = deps.sessions.get(p.sessionId);
    if (existing && hasActiveSettleJanitor(existing)) {
      if (p.mode === "plan") await stopSessionSettleJanitor(existing);
      else await waitSessionSettling(existing);
    }
    const rec = opts.sessions.setMode(p.sessionId, p.mode, actingProgram(ctx.client));
    return { sessionId: rec.sessionId, mode: rec.mode };
  }
  if (method === "sessions.setModel") {
    const p = params as { sessionId: string; model: string; effort?: "low" | "medium" | "high" | "xhigh" };
    const before = requireSession(deps, p.sessionId);
    if (!modelResolves(deps, p.model, before.projectRoot)) {
      throw jsonRpcError(ERROR_CODES.invalid_params, `model does not resolve: ${p.model}`);
    }
    const rec = opts.sessions.setModel(p.sessionId, p.model, p.effort, actingProgram(ctx.client));
    return {
      sessionId: rec.sessionId,
      model: rec.model,
      ...(rec.effort !== undefined ? { effort: rec.effort } : {}),
    };
  }
  throw Object.assign(new Error(`method not implemented: ${method}`), { code: METHOD_NOT_FOUND });
}
