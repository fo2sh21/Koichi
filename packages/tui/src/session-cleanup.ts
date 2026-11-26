import type { DaemonClient } from "../../../src/client/types.ts";

export interface SessionCleanup {
  trackCreated(sessionId: string): void;
  markUsed(sessionId: string): void;
  cleanup(): Promise<void>;
}

export function createSessionCleanup(
  client: DaemonClient,
  opts: { sessionId?: string; title?: string },
): SessionCleanup {
  let createdId: string | undefined;
  let used = false;
  const eligible = opts.sessionId === undefined && opts.title === undefined;
  return {
    trackCreated(sessionId: string): void {
      if (eligible) createdId = sessionId;
    },
    markUsed(sessionId: string): void {
      if (createdId !== undefined && sessionId === createdId) used = true;
    },
    async cleanup(): Promise<void> {
      if (createdId === undefined || used) return;
      const sessionId = createdId;
      createdId = undefined;
      try {
        await client.request("sessions.delete", { sessionId });
      } catch {}
    },
  };
}
