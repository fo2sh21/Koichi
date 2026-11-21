import { appendEvent } from "../../core/event-log.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { killRunBackgroundProcesses } from "../../tools/run_cmd/background.ts";
import { withLogWriteRetry } from "./log-retry.ts";

export async function cleanupRunBackgroundAtEnd(db: Database, runId: string): Promise<void> {
  try {
    let reason = "run_ended";
    try {
      const row = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
      if (row?.status === "paused") reason = "run_paused";
    } catch {
      reason = "run_ended";
    }
    let stopped: { handle: string; pid: number }[] = [];
    try {
      stopped = await killRunBackgroundProcesses(runId);
    } catch {
      return;
    }
    for (const s of stopped) {
      try {
        withLogWriteRetry("process.stopped", () =>
          appendEvent(db, runId, "process.stopped", { handle: s.handle, pid: s.pid, reason }, { actor: "kernel" }),
        );
      } catch {
        continue;
      }
    }
  } catch {
    return;
  }
}
