import { appendEvent } from "../../core/event-log.ts";
import type { QuotaReading } from "../../providers/quota-types.ts";
import { fewerStops } from "./fewer-stops.ts";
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

function collectQuotaReasons(
  reading: Extract<QuotaReading, { windows: unknown }>,
  stopAtPercent: number,
  minBalance: number,
): string[] {
  const reasons: string[] = [];
  for (const w of reading.windows) {
    if (w.limited) reasons.push(`quota ${w.id} rate-limited`);
    if (w.percent >= stopAtPercent) reasons.push(`quota ${w.id} ${w.percent}% >= ${stopAtPercent}%`);
  }
  for (const b of reading.balances ?? []) {
    if (!b.available) reasons.push(`balance ${b.currency} unavailable`);
    if (b.amount <= minBalance) reasons.push(`balance ${b.currency} ${b.amount} <= ${minBalance}`);
  }
  return reasons;
}

/** When this source can be used again, or null when it has no reset time (an empty balance, for example). */
function sourceResetsAt(reading: QuotaReading, stopAtPercent: number, minBalance: number): string | null {
  if ("error" in reading) return null;
  if ((reading.balances ?? []).some((b) => !b.available || b.amount <= minBalance)) return null;
  const times = reading.windows.filter((w) => w.limited || w.percent >= stopAtPercent).map((w) => w.resetsAt ?? "");
  return times.every((t) => Number.isFinite(Date.parse(t))) ? (times.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null) : null;
}

export async function checkQuotaBeforeTurn(
  rc: RunContext,
  cursor: string | null,
  frames: CursorFrame[],
): Promise<GraphRunOutcome | null> {
  const gate = rc.opts.quota;
  if (!gate) return null;

  const activeSources = gate.sources.filter((s) => !rc.quotaStoppedSources.has(s.provider));
  if (activeSources.length === 0) return null;

  const scheduled = !rc.quotaFirstTurnSeen || rc.quotaTurnsSinceRead >= gate.everyTurns;
  const shouldRead = scheduled || rc.quotaReadNext;
  rc.quotaFirstTurnSeen = true;

  if (!shouldRead) {
    rc.quotaTurnsSinceRead++;
    return null;
  }

  rc.quotaTurnsSinceRead = 1;
  rc.quotaReadNext = false;

  const readings = await Promise.all(activeSources.map((s) => s.read()));
  for (const reading of readings) {
    withLogWriteRetry("quota.reading", () =>
      appendEvent(rc.db, rc.runId, "quota.reading", reading, { actor: "kernel" }),
    );
  }

  let allSourcesExhausted = true;
  const prefixReasons = gate.sources.length > 1;
  const allReasons: string[] = [];
  for (let i = 0; i < activeSources.length; i++) {
    const source = activeSources[i]!;
    const reading = readings[i]!;
    if ("error" in reading) {
      if (reading.error.kind === "no_plan" || reading.error.kind === "auth") {
        rc.quotaStoppedSources.add(source.provider);
      }
      allSourcesExhausted = false;
      continue;
    }
    const reasons = collectQuotaReasons(reading, gate.stopAtPercent, gate.minBalance);
    if (reasons.length === 0) {
      allSourcesExhausted = false;
      continue;
    }
    for (const r of reasons) {
      allReasons.push(prefixReasons ? `${source.provider}: ${r}` : r);
    }
  }

  const chain = gate.chain ?? gate.sources.map((s) => s.provider);
  const sourceProviders = new Set(gate.sources.map((s) => s.provider));
  const allProvidersHaveSource = chain.length > 0 && chain.every((p) => sourceProviders.has(p));

  if (!allProvidersHaveSource || rc.quotaStoppedSources.size > 0 || !allSourcesExhausted || allReasons.length === 0) {
    return null;
  }

  withLogWriteRetry("budget.exceeded", () =>
    appendEvent(
      rc.db,
      rc.runId,
      "budget.exceeded",
      { advisory: true, reasons: allReasons, quota: true },
      { actor: "kernel" },
    ),
  );
  const resets = fewerStops(rc) ? readings.map((r) => sourceResetsAt(r, gate.stopAtPercent, gate.minBalance)).filter((t) => t !== null) : [];
  const resetsAt = resets.sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  return saveCursorAndPause(
    rc,
    "budget_threshold",
    {
      summary: `Paused at quota: ${allReasons.join("; ")}${resetsAt ? `. Can go on after ${resetsAt}` : ""}`,
      reasons: allReasons,
      ...(resetsAt ? { resetsAt } : {}),
    },
    cursor,
    frames,
    null,
  );
}
