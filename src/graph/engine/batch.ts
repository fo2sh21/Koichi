import type { Reversibility } from "../../tools/contracts.ts";
import type { ModelToolProposal } from "../nodes.ts";
import { dispatchSingleTool } from "./dispatch.ts";
import { handleBreakerTrigger } from "./guards.ts";
import { pushObservation } from "./observations.ts";
import type { RunContext } from "./run-context.ts";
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
}

export async function dispatchBatch(rc: RunContext, req: BatchRequest): Promise<GraphRunOutcome | undefined> {
  const { maxFailuresCap } = rc;
  for (let i = 0; i < req.proposals.length; i++) {
    const prop = req.proposals[i];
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
      if (rc.consecutiveFailures >= maxFailuresCap) {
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
    );
    if (disp.earlyReturn) return disp.earlyReturn;
  }
  return undefined;
}
