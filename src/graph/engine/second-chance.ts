import { appendEvent } from "../../core/event-log.ts";
import { fewerStops } from "./fewer-stops.ts";
import { markDistinctProgress } from "./guards.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import type { RunContext } from "./run-context.ts";

const MARK = "breaker_second_chance";

/** With fewerStops, a run that goes in circles is told once to change its approach; the next time the breaker stops it. */
export function secondChance(rc: RunContext, breaker: "repeated_call" | "repeated_failures", detail: string): boolean {
  if (!fewerStops(rc)) return false;
  const used = rc.db
    .query("SELECT 1 FROM events WHERE run_id = ? AND kind = 'loop.warn' AND json_extract(payload, '$.reason') = ? LIMIT 1")
    .get(rc.runId, MARK);
  if (used) return false;
  withLogWriteRetry("loop.warn.second_chance", () =>
    appendEvent(rc.db, rc.runId, "loop.warn", { reason: MARK, breaker, detail }, { actor: "kernel" }),
  );
  rc.consecutiveFailures = 0;
  rc.callHistory.length = 0;
  markDistinctProgress(rc);
  rc.pendingNotes.push({
    source: "harness",
    item: {
      kind: "note",
      text: `You are going in circles: ${detail}. Do not repeat that. Take a different approach, or finish with what you have and say plainly what does not work. If this happens again the run stops.`,
    },
  });
  return true;
}
