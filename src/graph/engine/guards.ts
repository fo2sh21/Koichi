import { wallClock } from "../../core/clock.ts";
import { appendEvent, budgetWindowStatus } from "../../core/event-log.ts";
import { InterruptedError, WatchdogTimeoutError, withLogWriteRetry } from "./log-retry.ts";
import { failRunWithReason, saveCursorAndPause } from "./outcomes.ts";
import type { RunContext } from "./run-context.ts";
import type { CursorFrame, GraphRunOutcome } from "./types.ts";
import type { ModelToolProposal } from "../nodes.ts";

export function markDistinctProgress(rc: RunContext): void {
  rc.lastProgressAtMs = wallClock(); // operational (watchdog)
  rc.stallRetryUsed = false;
}

// Stream activity keeps only the current call alive; it must not count as progress, or repeated no-op turns would never trip the watchdog.
export function markStreamActivity(rc: RunContext): void {
  rc.lastStreamAtMs = wallClock(); // operational (watchdog)
}

export function handleBreakerTrigger(
  rc: RunContext,
  breakerReason: "no_progress" | "repeated_call" | "repeated_failures",
  detail: string,
  summaryPayload: Record<string, unknown>,
  currentNodeId: string | null,
  frames: CursorFrame[],
  parentEventId?: number | null,
  dropped: readonly ModelToolProposal[] = [],
): GraphRunOutcome {
  const { desugared } = rc;
  // Proposals the breaker stops from running are logged, so every proposal is accounted for.
  for (const p of dropped) {
    withLogWriteRetry("tool.dropped", () =>
      appendEvent(
        rc.db,
        rc.runId,
        "tool.dropped",
        { nodeId: summaryPayload.nodeId ?? null, tool: String(p?.tool ?? "unknown"), reason: breakerReason },
        { actor: "kernel" },
      ),
    );
  }
  if (desugared.tier === "auto") {
    return failRunWithReason(rc, breakerReason, detail, parentEventId);
  }
  return saveCursorAndPause(
    rc,
    breakerReason,
    { summary: detail, ...summaryPayload },
    currentNodeId,
    frames,
    null,
    parentEventId,
  );
}

export const INACTIVITY_ABSOLUTE_FACTOR = 20;

export async function runWithInactivityTimeout<T>(
  rc: RunContext,
  label: string,
  fn: (signal: AbortSignal) => Promise<T>,
  opts?: { idleMs?: number; freshWindow?: boolean },
): Promise<T> {
  const { watchdogMs } = rc;
  const idleMs = Math.max(watchdogMs, opts?.idleMs ?? 0);
  const startMs = wallClock(); // operational (watchdog)
  const fresh = opts?.freshWindow === true;
  const remainingMs = fresh ? watchdogMs : watchdogMs - (startMs - rc.lastProgressAtMs); // operational (watchdog)
  if (remainingMs <= 0) {
    throw new WatchdogTimeoutError(`inactivity watchdog (${watchdogMs}ms) exceeded before ${label}`);
  }
  rc.lastStreamAtMs = 0;
  const floorMs = fresh ? startMs : 0;
  const absoluteDeadlineMs = startMs + Math.max(watchdogMs * INACTIVITY_ABSOLUTE_FACTOR, idleMs);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const abort = new AbortController();
  const external = rc.opts.signal;
  if (external?.aborted) {
    throw new InterruptedError(`interrupted before ${label}`);
  }
  let onExternalAbort: (() => void) | null = null;
  const externalGate = new Promise<never>((_, reject) => {
    if (!external) return;
    onExternalAbort = () => {
      abort.abort();
      reject(new InterruptedError(`interrupted during ${label}`));
    };
    external.addEventListener("abort", onExternalAbort, { once: true });
  });
  externalGate.catch(() => {});
  const p = Promise.resolve().then(() => fn(abort.signal));
  p.catch(() => {});
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        const fire = (): void => {
          const now = wallClock();
          const idleLeft = idleMs - (now - Math.max(floorMs, rc.lastProgressAtMs, rc.lastStreamAtMs)); // operational (watchdog)
          const left = Math.min(idleLeft, absoluteDeadlineMs - now);
          if (left > 0) {
            timer = setTimeout(fire, left);
            return;
          }
          abort.abort();
          reject(new WatchdogTimeoutError(`inactivity watchdog (${watchdogMs}ms) exceeded during ${label}`));
        };
        timer = setTimeout(fire, remainingMs + idleMs - watchdogMs);
      }),
      ...(external ? [externalGate] : []),
    ]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (external && onExternalAbort !== null) {
      external.removeEventListener("abort", onExternalAbort);
    }
  }
}

export function checkWatchdog(rc: RunContext, currentNodeId: string | null, frames: CursorFrame[]): GraphRunOutcome | null {
  const { watchdogMs } = rc;
  if (wallClock() - rc.lastProgressAtMs > watchdogMs) { // operational (watchdog)
    return handleBreakerTrigger(
      rc,
      "no_progress",
      `inactivity watchdog (${watchdogMs}ms) exceeded`,
      { nodeId: currentNodeId },
      currentNodeId,
      frames,
    );
  }
  return null;
}

export function checkBudgetBeforeTurn(
  rc: RunContext,
  currentNodeId: string | null,
  frames: CursorFrame[],
): GraphRunOutcome | null {
  const { db, opts, runId } = rc;
  const bwin = budgetWindowStatus(db, runId, { notifyOnly: opts.notifyOnly });
  if (bwin.watchReached && !bwin.watchAlreadyEmitted) {
    withLogWriteRetry("budget.watch", () =>
      appendEvent(
        db,
        runId,
        "budget.watch",
        {
          windowStepsUsed: bwin.windowStepsUsed,
          windowStepsMax: bwin.windowStepsMax,
          windowTokensUsed: bwin.windowTokensUsed,
          windowTokensMax: bwin.windowTokensMax,
          estimatedCostUsd: bwin.estimatedCostUsd,
          windowCostMax: bwin.windowCostMax,
          wrapUpTurnsRemaining: 1,
        },
        { actor: "kernel" },
      ),
    );
  }
  const refreshed = budgetWindowStatus(db, runId, { notifyOnly: opts.notifyOnly });
  if (refreshed.shouldPause) {
    withLogWriteRetry("budget.exceeded", () =>
      appendEvent(
        db,
        runId,
        "budget.exceeded",
        {
          advisory: true,
          stepsUsed: refreshed.stepsUsed,
          stepsMax: refreshed.stepsMax,
          windowStepsUsed: refreshed.windowStepsUsed,
          windowStepsMax: refreshed.windowStepsMax,
          tokensUsed: refreshed.tokensUsed,
          tokensMax: refreshed.tokensMax,
          estimatedCostUsd: refreshed.estimatedCostUsd,
          costMax: refreshed.costMax,
          reasons: refreshed.reasons,
        },
        { actor: "kernel" },
      ),
    );
    return saveCursorAndPause(
      rc,
      "budget_threshold",
      {
        summary: `Paused at budget threshold: ${refreshed.reasons.join("; ")}`,
        reasons: refreshed.reasons,
        estimatedCostUsd: refreshed.estimatedCostUsd,
      },
      currentNodeId,
      frames,
      null,
    );
  }
  return null;
}

export const TOOL_BOUND_GRACE_MS = 30_000;

// A tool that enforces its own timeout gets that long (plus grace, so its own error wins) before the idle watchdog fires.
export function toolIdleBound(def: { maxRunMs?: (args: unknown) => number | undefined }, args: unknown): { idleMs?: number } | undefined {
  const bound = def.maxRunMs?.(args);
  return typeof bound === "number" && Number.isFinite(bound) && bound > 0 ? { idleMs: bound + TOOL_BOUND_GRACE_MS } : undefined;
}
