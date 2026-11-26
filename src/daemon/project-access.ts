import { resolve } from "node:path";
import { ERROR_CODES } from "../protocol/errors.ts";
import { containedIn } from "../tools/paths.ts";
import type { ConnectionContext } from "./connection.ts";
import { jsonRpcError } from "./sessions/errors.ts";
import type { SessionDeps } from "./sessions/turns.ts";

export function isInsideProjects(path: string, projects: readonly string[]): boolean {
  const target = resolve(path);
  return projects.some((root) => containedIn(resolve(root), target));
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
  const sessionId = rec["sessionId"];
  if (typeof sessionId !== "string") return;
  const session = deps.sessions.get(sessionId);
  if (!session) return;
  if (!isInsideProjects(session.projectRoot, projects)) {
    throw jsonRpcError(ERROR_CODES.not_found, `unknown session: ${sessionId}`);
  }
}
