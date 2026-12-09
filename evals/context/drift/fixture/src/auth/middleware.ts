import type { SessionStore } from "./sessions.ts";

export class Unauthorized extends Error {}

export function requireSession(sessions: SessionStore, req: Request): string {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer ([0-9a-f]{64})$/.exec(header);
  if (!match) throw new Unauthorized("missing bearer token");
  const userId = sessions.get(match[1]!);
  if (!userId) throw new Unauthorized("invalid or expired session");
  return userId;
}
