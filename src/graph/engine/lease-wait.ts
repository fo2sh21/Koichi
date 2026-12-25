import type { SqlDb } from "../../core/sqlite.ts";
import { appendEvent } from "../../core/event-log.ts";
import { acquireWorkspaceLease, WorkspaceLeaseConflictError, type AcquiredWorkspaceLease } from "../../core/lease.ts";
import { markDistinctProgress } from "./guards.ts";
import { InterruptedError, withLogWriteRetry } from "./log-retry.ts";
import { fewerStops } from "./fewer-stops.ts";
import type { RunContext } from "./run-context.ts";

const RETRY_GAPS_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 60_000];

function waitOrInterrupt(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = (): void => {
      clearTimeout(timer);
      reject(new InterruptedError("interrupted while waiting for another run to finish with this project"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });
}

/** Takes the project lease. With `wait` it retries for about two minutes before the conflict reaches the caller. */
export async function acquireLease(input: {
  db: SqlDb;
  runId: string;
  roots: string[];
  stateDir: string;
  wait: boolean;
  gapsMs?: readonly number[];
  signal?: AbortSignal;
}): Promise<{ lease: AcquiredWorkspaceLease; waited: boolean }> {
  const { db, runId } = input;
  const gaps = input.wait ? (input.gapsMs ?? RETRY_GAPS_MS) : [];
  for (let attempt = 0; ; attempt++) {
    try {
      const lease = acquireWorkspaceLease(db, runId, input.roots, { stateDir: input.stateDir });
      return { lease, waited: attempt > 0 };
    } catch (err) {
      const gap = gaps[attempt];
      if (!(err instanceof WorkspaceLeaseConflictError) || gap === undefined) throw err;
      if (attempt === 0) {
        withLogWriteRetry("loop.warn.lease_wait", () =>
          appendEvent(
            db,
            runId,
            "loop.warn",
            { reason: "lease_wait", holdingRunId: err.holdingRunId, holdingPid: err.holdingPid, root: err.rootReal },
            { actor: "kernel" },
          ),
        );
      }
      await waitOrInterrupt(gap, input.signal);
    }
  }
}

export async function acquireLeaseForRun(rc: RunContext, roots: string[], stateDir: string): Promise<{ lease: AcquiredWorkspaceLease; waited: boolean }> {
  const got = await acquireLease({
    db: rc.db,
    runId: rc.runId,
    roots,
    stateDir,
    wait: fewerStops(rc),
    ...(rc.opts.leaseRetryGapsMs ? { gapsMs: rc.opts.leaseRetryGapsMs } : {}),
    ...(rc.opts.signal ? { signal: rc.opts.signal } : {}),
  });
  if (got.waited) markDistinctProgress(rc);
  return got;
}
