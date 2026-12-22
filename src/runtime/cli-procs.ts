import { appendEvent, scrubSecrets } from "../core/event-log.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import { isPidAlive } from "../core/state-dir.ts";
import {
  listDetachedProcesses,
  processImageMatches,
  removeDetachedRecord,
  type BgRecord,
} from "../tools/run_cmd/bg-store.ts";
import { killProcessTree } from "../tools/run_cmd/kill.ts";

function entryStatus(record: BgRecord): { handle: string; pid: number; runId: string; command: string; alive: boolean } {
  return { handle: record.handle, pid: record.pid, runId: record.runId, command: scrubSecrets(record.command) as string, alive: isPidAlive(record.pid) };
}

export async function runProcsCommand(
  argv: string[],
  opts: { stateDir?: string; db: Database },
): Promise<{ exitCode: number; output: unknown }> {
  const sub = argv[0];
  if (sub === "list") {
    return { exitCode: 0, output: listDetachedProcesses(opts.stateDir).map(entryStatus) };
  }
  if (sub === "stop") {
    const handle = argv[1];
    if (typeof handle !== "string" || handle.length === 0) {
      throw new Error("usage: cli.ts procs stop <handle> [--state-dir dir]");
    }
    const record = listDetachedProcesses(opts.stateDir).find((r) => r.handle === handle);
    if (!record) throw new Error(`unknown background handle: ${handle}`);
    if (isPidAlive(record.pid)) {
      const matches = await processImageMatches(record.pid, record.image);
      if (!matches) throw new Error(`pid ${record.pid} image mismatch: expected ${record.image}`);
      await killProcessTree([record.pid]);
    }
    removeDetachedRecord(opts.stateDir, handle);
    appendEvent(opts.db, record.runId, "process.stopped", { handle, pid: record.pid, reason: "procs_stop" }, { actor: "kernel" });
    return { exitCode: 0, output: { handle, pid: record.pid, stopped: true } };
  }
  throw new Error("usage: cli.ts procs <list|stop <handle>> [--state-dir dir]");
}
