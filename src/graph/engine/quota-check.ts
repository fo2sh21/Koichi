import { appendEvent } from "../../core/event-log.ts";
import type { QuotaReading } from "../../providers/quota-types.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import { saveCursorAndPause } from "./outcomes.ts";
import type { RunContext } from "./run-context.ts";
import type { CursorFrame, GraphRunOutcome } from "./types.ts";

export function noteBillingSource(rc: RunContext, billingSource: string | undefined): void {
  if (!billingSource) return;
  if (rc.lastBillingSource !== null && billingSource !== rc.lastBillingSource) {
    rc.quotaReadNext = true;
  }
  rc.lastBillingSource = billingSource;
}

export function noteRateLimitedTurn(rc: RunContext): void {
  rc.quotaReadNext = true;
}

function collectQuotaReasons(reading: Extract<QuotaReading, { windows: unknown }>, stopAtPercent: number): string[] {
  const reasons: string[] = [];
  for (const w of reading.windows) {
    if (w.limited) reasons.push(`quota ${w.id} rate-limited`);
    if (w.percent >= stopAtPercent) reasons.push(`quota ${w.id} ${w.percent}% >= ${stopAtPercent}%`);
  }
  return reasons;
}

export async function checkQuotaBeforeTurn(
  rc: RunContext,
  cursor: string | null,
  frames: CursorFrame[],
): Promise<GraphRunOutcome | null> {
  const gate = rc.opts.quota;
  if (!gate || rc.quotaStopped) return null;

  const scheduled = !rc.quotaFirstTurnSeen || rc.quotaTurnsSinceRead >= gate.everyTurns;
  const shouldRead = scheduled || rc.quotaReadNext;
  rc.quotaFirstTurnSeen = true;

  if (!shouldRead) {
    rc.quotaTurnsSinceRead++;
    return null;
  }

  rc.quotaTurnsSinceRead = 1;
  rc.quotaReadNext = false;

  const reading = await gate.read();
  withLogWriteRetry("quota.reading", () =>
    appendEvent(rc.db, rc.runId, "quota.reading", reading, { actor: "kernel" }),
  );

  if ("error" in reading) {
    if (reading.error.kind === "no_plan" || reading.error.kind === "auth") {
      rc.quotaStopped = true;
    }
    return null;
  }

  const reasons = collectQuotaReasons(reading, gate.stopAtPercent);
  if (reasons.length === 0) return null;

  withLogWriteRetry("budget.exceeded", () =>
    appendEvent(
      rc.db,
      rc.runId,
      "budget.exceeded",
      { advisory: true, reasons, quota: true },
      { actor: "kernel" },
    ),
  );
  return saveCursorAndPause(
    rc,
    "budget_threshold",
    { summary: `Paused at quota: ${reasons.join("; ")}`, reasons },
    cursor,
    frames,
    null,
  );
}
