import { appendEvent } from "../../core/event-log.ts";
import { sha256Hex } from "../../core/state-dir.ts";
import type { ModelToolProposal } from "../nodes.ts";
import type { ToolDispatchResult } from "../runtime.ts";
import { handleBreakerTrigger, markDistinctProgress } from "./guards.ts";
import { canonicalJson, stripEphemeralFields, withLogWriteRetry } from "./log-retry.ts";
import { pushObservation } from "./observations.ts";
import type { formatProposalArgsForLog } from "../../tools/write_file.ts";
import type { RunContext } from "./run-context.ts";
import type { CursorFrame, GraphRunOutcome } from "./types.ts";

type FormattedProposalArgs = ReturnType<typeof formatProposalArgsForLog>;

export function trackRepeatCall(input: {
  rc: RunContext;
  nodeId: string;
  toolName: string;
  formatted: FormattedProposalArgs;
  output: unknown;
  resEventId: number;
  nextCursorNodeId: string | null | undefined;
  frames: CursorFrame[];
  remainingProposals: ModelToolProposal[] | undefined;
}): { result: ToolDispatchResult; earlyReturn: GraphRunOutcome } | null {
  const { rc, nodeId, toolName, formatted, output, resEventId, nextCursorNodeId, frames, remainingProposals } = input;
  const { db, runId, desugared, observations, stateMap, callHistory, repeatedWarnCap, repeatedPauseCap } = rc;
  rc.consecutiveFailures = 0;
  pushObservation(observations, { tool: toolName, ok: true, output });
  stateMap.set("lastToolOutput", output);

  const sig = `${toolName}:${canonicalJson(formatted.logArgs)}`;
  const resultHash = sha256Hex(canonicalJson(stripEphemeralFields(output)));
  callHistory.push({ sig, resultHash });

  let identicalTailCount = 0;
  for (let i = callHistory.length - 1; i >= 0; i--) {
    if (callHistory[i].sig === sig && callHistory[i].resultHash === resultHash) {
      identicalTailCount++;
    } else {
      break;
    }
  }

  let twoStepCycleCount = 0;
  if (callHistory.length >= 4) {
    const a = callHistory[callHistory.length - 2];
    const b = callHistory[callHistory.length - 1];
    if (a.sig !== b.sig) {
      let pairs = 0;
      for (let i = callHistory.length - 2; i >= 0; i -= 2) {
        const curA = callHistory[i];
        const curB = callHistory[i + 1];
        if (
          curA &&
          curB &&
          curA.sig === a.sig &&
          curA.resultHash === a.resultHash &&
          curB.sig === b.sig &&
          curB.resultHash === b.resultHash
        ) {
          pairs++;
        } else {
          break;
        }
      }
      twoStepCycleCount = pairs;
    }
  }

  const effectiveRepeat = Math.max(identicalTailCount, twoStepCycleCount);
  if (effectiveRepeat === repeatedWarnCap) {
    withLogWriteRetry("loop.warn.repeated_call", () =>
      appendEvent(
        db,
        runId,
        "loop.warn",
        { reason: "repeated_call_warning", tool: toolName, count: effectiveRepeat },
        { actor: "kernel" },
      ),
    );
  } else if (effectiveRepeat <= 1) {
    markDistinctProgress(rc);
  }

  if (effectiveRepeat >= repeatedPauseCap) {
    const nextCursorOnRepeat =
      nextCursorNodeId !== undefined
        ? nextCursorNodeId
        : (desugared.edgesByFrom.get(nodeId)?.[0]?.to ?? nodeId);
    const early = handleBreakerTrigger(
      rc,
      "repeated_call",
      `repeated call (${effectiveRepeat}x) on ${toolName}`,
      { tool: toolName, count: effectiveRepeat },
      nextCursorOnRepeat,
      frames,
      resEventId,
      remainingProposals,
    );
    return {
      result: { ok: true, output, eventId: resEventId, earlyOutcome: early },
      earlyReturn: early,
    };
  }
  return null;
}
