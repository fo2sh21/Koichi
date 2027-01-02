import { statSync } from "node:fs";
import { resolve } from "node:path";
import { ERROR_CODES } from "../protocol/errors.ts";
import { unscrubHomeDir } from "../core/checkpoint-multipath.ts";
import { containedIn, norm, rootRealOf } from "../tools/paths.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import type { ConnectionContext } from "./connection.ts";
import { jsonRpcError } from "./sessions/errors.ts";
import type { SessionDeps } from "./sessions/turns.ts";

export function canonicalProjectRoot(path: string): string | null {
  return rootRealOf(path);
}

export function canonicalProjectDir(path: string): string | null {
  const real = rootRealOf(path);
  if (real === null) return null;
  try {
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

export function isInsideProjects(path: string, projects: readonly string[]): boolean {
  const target = canonicalProjectRoot(path) ?? resolve(path);
  return projects.some((root) => {
    const base = canonicalProjectRoot(root) ?? resolve(root);
    return containedIn(base, target);
  });
}

export function sameProjectRoot(a: string, b: string): boolean {
  const left = canonicalProjectRoot(a) ?? resolve(a);
  const right = canonicalProjectRoot(b) ?? resolve(b);
  return norm(left) === norm(right);
}

export function ensureRunProjectsTable(db: Database): void {
  db.exec("CREATE TABLE IF NOT EXISTS daemon_run_projects (run_id TEXT PRIMARY KEY, project_root TEXT NOT NULL, mode TEXT)");
}

export function recordRunProject(db: Database, runId: string, projectRoot: string, mode?: string): void {
  ensureRunProjectsTable(db);
  db.query("INSERT OR REPLACE INTO daemon_run_projects (run_id, project_root, mode) VALUES (?, ?, ?)").run(runId, projectRoot, mode ?? null);
}

export function runStartedMeta(db: Database, runId: string): { projectRoot: string; mode?: string } | null {
  try {
    ensureRunProjectsTable(db);
    const rec = db
      .query("SELECT project_root, mode FROM daemon_run_projects WHERE run_id = ?")
      .get(runId) as { project_root: string; mode: string | null } | null;
    if (rec && typeof rec.project_root === "string") {
      return typeof rec.mode === "string" ? { projectRoot: rec.project_root, mode: rec.mode } : { projectRoot: rec.project_root };
    }
  } catch {
    return null;
  }
  try {
    const row = db
      .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'run.started' ORDER BY seq ASC LIMIT 1")
      .get(runId) as { payload: string } | null;
    if (!row) return null;
    const rec = JSON.parse(row.payload) as { projectRoot?: unknown; mode?: unknown };
    if (typeof rec.projectRoot !== "string") return null;
    const projectRoot = unscrubHomeDir(rec.projectRoot);
    return typeof rec.mode === "string" ? { projectRoot, mode: rec.mode } : { projectRoot };
  } catch {
    return null;
  }
}

export function collectSessionTurnRuns(db: Database): Set<string> {
  const out = new Set<string>();
  try {
    const rows = db.query("SELECT payload FROM events WHERE kind = 'session.turn_started'").all() as { payload: string }[];
    for (const row of rows) {
      try {
        const rec = JSON.parse(row.payload) as { runId?: unknown };
        if (typeof rec.runId === "string") out.add(rec.runId);
      } catch {}
    }
  } catch {}
  return out;
}

export function isSessionTurnRun(db: Database, runId: string): boolean {
  return collectSessionTurnRuns(db).has(runId);
}

export function assertProjectAccess(method: string, params: unknown, ctx: ConnectionContext, deps: SessionDeps): void {
  const projects = ctx.client?.projects;
  if (!projects || projects.length === 0) return;
  if (typeof params !== "object" || params === null) return;
  const rec = params as Record<string, unknown>;
  if (method === "sessions.create" && typeof rec["projectRoot"] === "string") {
    if (!isInsideProjects(rec["projectRoot"], projects)) {
      throw jsonRpcError(ERROR_CODES.forbidden_scope, `project root ${rec["projectRoot"]} is outside this client's projects`);
    }
    return;
  }
  if (
    (method === "runs.start" || method === "outside.list" || method === "outside.approve" || method === "models.list" || method === "sessions.list") &&
    typeof rec["projectRoot"] === "string"
  ) {
    if (!isInsideProjects(rec["projectRoot"], projects)) {
      throw jsonRpcError(ERROR_CODES.forbidden_scope, `project root ${rec["projectRoot"]} is outside this client's projects`);
    }
    return;
  }
  if (method === "runs.cancel" && typeof rec["runId"] === "string") {
    if (isSessionTurnRun(deps.db, rec["runId"])) {
      throw jsonRpcError(ERROR_CODES.not_found, `unknown run: ${rec["runId"]}`);
    }
    const meta = runStartedMeta(deps.db, rec["runId"]);
    if (!meta || !isInsideProjects(meta.projectRoot, projects)) {
      throw jsonRpcError(ERROR_CODES.not_found, `unknown run: ${rec["runId"]}`);
    }
    return;
  }
  const sessionId = rec["sessionId"];
  if (typeof sessionId !== "string") return;
  const session = deps.sessions.get(sessionId);
  if (!session) return;
  if (!isInsideProjects(session.projectRoot, projects)) {
    throw jsonRpcError(ERROR_CODES.not_found, `unknown session: ${sessionId}`);
  }
}
