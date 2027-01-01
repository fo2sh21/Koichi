import { ERROR_CODES } from "../protocol/errors.ts";
import type { AuthedClient } from "./connection.ts";
import { jsonRpcError } from "./sessions/errors.ts";
import type { SessionStore } from "./sessions/store.ts";

export function activeTurnCount(sessions: SessionStore, clientId: string): number {
  let count = 0;
  for (const rec of sessions.liveSessions()) {
    if (rec.turn?.clientId === clientId) count++;
  }
  return count;
}

export function assertRunLimit(client: AuthedClient | null | undefined, running: number): void {
  if (client === null || client === undefined || client.maxRuns === undefined) return;
  const limit = client.maxRuns;
  if (running >= limit) {
    throw jsonRpcError(
      ERROR_CODES.rate_limited,
      `run limit reached: program "${client.name}" is limited to ${limit} run${limit === 1 ? "" : "s"} running at once`,
    );
  }
}
