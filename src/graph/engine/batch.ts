import { appendEvent, withEventTransaction } from "../../core/event-log.ts";
import { deepFreeze } from "../../core/freeze.ts";
import { ingestTranscriptItems, type TranscriptEntry } from "../../core/transcript.ts";
import { formatProposalArgsForLog } from "../../tools/write_file.ts";
import type { Reversibility } from "../../tools/contracts.ts";
import type { ModelToolProposal } from "../nodes.ts";
import { planBatch } from "./batch-plan.ts";
import { prefetchableGroup, startGroupPrefetch, type PrefetchedRun } from "./batch-prefetch.ts";
import { dispatchSingleTool } from "./dispatch.ts";
import { handleBreakerTrigger } from "./guards.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import { noteAppended } from "./provider-turn.ts";
import { pushObservation } from "./observations.ts";
import type { RunContext } from "./run-context.ts";
import { warnBeforeFailureStop } from "./failure-warning.ts";
import { secondChance } from "./second-chance.ts";
import type { CursorFrame, GraphRunOutcome } from "./types.ts";

export interface BatchRequest {
  nodeId: string;
  proposals: ModelToolProposal[];
  frames: CursorFrame[];
  nextCursorNodeId?: string | null;
  stopReasonAfterPending?: "completed" | "abstain" | "continue";
  retryCursorNodeId?: string | null;
  nodeReversibility?: Reversibility;
  retryFrames?: CursorFrame[];
  checkMalformed?: boolean;
  priorSerialFailed?: boolean;
}

export async function dispatchBatch(rc: RunContext, req: BatchRequest): Promise<GraphRunOutcome | undefined> {
  const { maxFailuresCap } = rc;
  const plan = planBatch(rc, req.proposals, req.nodeReversibility);
  let serialFailed = req.priorSerialFailed ?? false;
  const prefetched = new Map<number, PrefetchedRun>();
  for (let i = 0; i < req.proposals.length; i++) {
    const prop = req.proposals[i];
    const entry = plan[i];
    if (
      req.checkMalformed &&
      (!prop || typeof prop.tool !== "string" || typeof prop.args !== "object" || prop.args === null)
    ) {
      rc.consecutiveFailures++;
      pushObservation(rc.observations, {
        kind: "malformed_tool_args",
        tool: String(prop?.tool ?? "unknown"),
        error: "tool proposal requires string tool name and object args",
      });
      warnBeforeFailureStop(rc);
      if (rc.consecutiveFailures >= maxFailuresCap && !secondChance(rc, "repeated_failures", `${rc.consecutiveFailures} malformed tool calls in a row`)) {
        return handleBreakerTrigger(
          rc,
          "repeated_failures",
          "malformed tool proposal arguments",
          { nodeId: req.nodeId, failures: rc.consecutiveFailures },
          req.retryCursorNodeId ?? null,
          req.retryFrames ?? req.frames,
          null,
          req.proposals.slice(i + 1),
        );
      }
      continue;
    }
    if (serialFailed && entry.serial) {
      logSkippedCall(rc, req.nodeId, prop);
      continue;
    }
    let pre: PrefetchedRun | undefined = prefetched.get(i);
    if (pre === undefined) {
      const group = prefetchableGroup(plan, i);
      if (group) {
        for (const [k, v] of startGroupPrefetch(rc, req.proposals, group, req.nodeReversibility)) prefetched.set(k, v);
        pre = prefetched.get(i);
      }
    }
    const disp = await dispatchSingleTool(
      rc,
      req.nodeId,
      prop.tool,
      prop.args,
      undefined,
      req.proposals.slice(i + 1),
      req.frames,
      req.nextCursorNodeId,
      req.stopReasonAfterPending,
      req.retryCursorNodeId,
      req.nodeReversibility,
      undefined,
      req.retryFrames,
      prop.toolCallId,
      entry.verdict,
      pre,
    );
    if (disp.earlyReturn) return disp.earlyReturn;
    if (!disp.result.ok && entry.serial) serialFailed = true;
  }
  return undefined;
}

function logSkippedCall(rc: RunContext, nodeId: string, prop: ModelToolProposal): void {
  const { db, runId } = rc;
  const frozenArgs = deepFreeze(structuredClone(prop.args));
  const formatted = formatProposalArgsForLog(prop.tool, frozenArgs);
  withLogWriteRetry("tool.result.skipped", () =>
    withEventTransaction(db, () => {
      const propEv = appendEvent(
        db,
        runId,
        "tool.proposed",
        {
          nodeId,
          tool: prop.tool,
          args: formatted.logArgs,
          ...(formatted.deferred
            ? { deferred: true, contentSha256: formatted.contentSha256, bytes: formatted.bytes }
            : {}),
        },
        { actor: "model" },
      );
      appendEvent(
        db,
        runId,
        "tool.result",
        { nodeId, proposalId: propEv.id, tool: prop.tool, ok: false, reason: "skipped_after_failure" },
        { parentId: propEv.id, actor: "kernel" },
      );
      if (typeof prop.toolCallId === "string") {
        const entries: TranscriptEntry[] = [
          {
            source: "harness",
            item: {
              kind: "tool_result",
              toolCallId: prop.toolCallId,
              ok: false,
              content: "not run: skipped because an earlier call in this batch failed",
            },
          },
        ];
        const stored = ingestTranscriptItems(db, entries);
        appendEvent(db, runId, "transcript.append", { items: stored.meta }, { actor: "kernel" });
        noteAppended(rc, stored.items);
      }
    }),
  );
}
