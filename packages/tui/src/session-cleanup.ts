import type { DaemonClient } from "../../../src/client/types.ts";

export interface SessionCleanup {
  trackCreated(sessionId: string): void;
  trackNew(sessionId: string): void;
  markUsed(sessionId: string): void;
  cleanup(): Promise<void>;
}

export function createSessionCleanup(
  client: DaemonClient,
  opts: { sessionId?: string; title?: string },
): SessionCleanup {
  const created = new Set<string>();
  const eligible = opts.sessionId === undefined && opts.title === undefined;
  return {
    trackCreated(sessionId: string): void {
      if (eligible) created.add(sessionId);
    },
    trackNew(sessionId: string): void {
      created.add(sessionId);
    },
    markUsed(sessionId: string): void {
      created.delete(sessionId);
    },
    async cleanup(): Promise<void> {
      const ids = [...created];
      created.clear();
      for (const sessionId of ids) {
        try {
          await client.request("sessions.delete", { sessionId });
        } catch {}
      }
    },
  };
}
