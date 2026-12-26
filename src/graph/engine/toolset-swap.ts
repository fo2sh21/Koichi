import { storeDbBlob } from "../../core/db-blobs.ts";
import { appendEvent, budgetWindowStatus } from "../../core/event-log.ts";
import { compilePrefix } from "../../context/compiler.ts";
import type { Provider } from "../../providers/types.ts";
import { runCompaction } from "./compact-run.ts";
import { governorConfig, resetGovernorStretch } from "./governor-check.ts";
import { handleBreakerTrigger, markDistinctProgress } from "./guards.ts";
import { WatchdogTimeoutError, withLogWriteRetry } from "./log-retry.ts";
import { failRunWithReason, saveCursorAndPause } from "./outcomes.ts";
import { pinnedPrefix, prefixContract, ProviderTurnError } from "./provider-turn.ts";
import { rcRegistry, type RunContext } from "./run-context.ts";
import type { CursorFrame, GraphRunOutcome } from "./types.ts";

function stop(
  rc: RunContext,
  reason: "provider_error" | "context_overflow",
  summary: string,
  detail: Record<string, unknown>,
  cursorNodeId: string | null,
  frames: CursorFrame[],
): GraphRunOutcome {
  if (rc.desugared.tier === "auto") {
    return failRunWithReason(rc, reason, summary, null, typeof detail.kind === "string" ? detail.kind : undefined);
  }
  return saveCursorAndPause(rc, reason, { summary, ...detail }, cursorNodeId, frames, null);
}

export async function maybeSwapToolsets(
  rc: RunContext,
  provider: Provider,
  nodeId: string,
  signal: AbortSignal,
  cursorNodeId: string | null,
  frames: CursorFrame[],
): Promise<GraphRunOutcome | null> {
  if (rc.pendingToolsets.length === 0) return null;
  let run: Awaited<ReturnType<typeof runCompaction>>;
  try {
    run = await runCompaction(rc, provider, nodeId, 1, governorConfig(rc), signal);
  } catch (e) {
    if (e instanceof WatchdogTimeoutError) {
      return handleBreakerTrigger(rc, "no_progress", e.message, { nodeId, reason: e.message }, cursorNodeId, frames);
    }
    if (e instanceof ProviderTurnError) {
      const detail = { nodeId, kind: e.error.kind, ...(e.error.status !== undefined ? { status: e.error.status } : {}) };
      return stop(rc, "provider_error", e.message, detail, cursorNodeId, frames);
    }
    throw e;
  }
  if (!run.ok) {
    if (budgetWindowStatus(rc.db, rc.runId, { notifyOnly: rc.opts.notifyOnly }).shouldPause) return null;
    return stop(rc, "context_overflow", "Toolset swap compaction failed.", { kind: "summary_failed" }, cursorNodeId, frames);
  }
  if (run.result.steps.length > 0) {
    markDistinctProgress(rc);
    resetGovernorStretch(rc);
  }
  if (run.result.steps.some((s) => s.strategy === "summarize")) rc.observations.length = 0;
  const swapped = [...rc.pendingToolsets];
  const previousPrefixRef = pinnedPrefix(rc).ref;
  for (const name of swapped) {
    if (!rc.activeToolsets.includes(name)) rc.activeToolsets.push(name);
  }
  rc.pendingToolsets = [];
  rc.persisted.activeToolsets = [...rc.activeToolsets];
  delete rc.persisted.pendingToolsets;
  const mcpServers = rc.opts.mcp?.promptServers() ?? [];
  const bytes = compilePrefix(rcRegistry(rc), {
    contract: { ...prefixContract(rc), activeToolsets: [...rc.activeToolsets] },
    ...(rc.opts.operatorInstructions ? { operatorInstructions: rc.opts.operatorInstructions } : {}),
    nodeProfile: rc.desugared.profile,
    ...(rc.mcpShownInFull.length > 0 ? { mcpShownInFull: rc.mcpShownInFull } : {}),
    ...(mcpServers.length > 0 ? { mcpServers } : {}),
  });
  const ref = storeDbBlob(rc.db, bytes);
  rc.prefix = { ref, bytes, stored: true };
  rc.persisted.prefixRef = ref;
  withLogWriteRetry("toolset.swapped", () =>
    appendEvent(
      rc.db,
      rc.runId,
      "toolset.swapped",
      { toolsets: swapped, prefixRef: ref, previousPrefixRef },
      { actor: "kernel" },
    ),
  );
  return null;
}
