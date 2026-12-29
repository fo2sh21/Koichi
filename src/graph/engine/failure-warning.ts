import { appendEvent } from "../../core/event-log.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import type { RunContext } from "./run-context.ts";

/** Covers two counts, not one, because a failed model turn shares the counter and can step over a single value. */
export function warnBeforeFailureStop(rc: RunContext): void {
  const { consecutiveFailures: count, maxFailuresCap: cap } = rc;
  if (count < 2 || count < cap - 2 || count >= cap) return;
  withLogWriteRetry("loop.warn.repeated_failures", () =>
    appendEvent(rc.db, rc.runId, "loop.warn", { reason: "repeated_failures_warning", count, cap }, { actor: "kernel" }),
  );
  rc.pendingNotes.push({
    source: "harness",
    item: {
      kind: "note",
      text: `${count} failures in a row; at ${cap} the run can be stopped. Read the last error and change what caused it before you call again. One call that works resets the count.`,
    },
  });
}
