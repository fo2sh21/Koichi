import { appendEvent } from "../../core/event-log.ts";
import { sha256Hex } from "../../core/state-dir.ts";
import type { ModelToolProposal } from "../nodes.ts";
import type { ToolDispatchResult } from "../runtime.ts";
import { handleBreakerTrigger, markDistinctProgress } from "./guards.ts";
import { maybeNoteDuplicateRead } from "./duplicate-read-note.ts";
import { canonicalJson, stripEphemeralFields, withLogWriteRetry } from "./log-retry.ts";
import { pushObservation } from "./observations.ts";
import type { formatProposalArgsForLog } from "../../tools/write_file.ts";
import type { RunContext } from "./run-context.ts";
import { secondChance } from "./second-chance.ts";
import type { CursorFrame, GraphRunOutcome } from "./types.ts";

type FormattedProposalArgs = ReturnType<typeof formatProposalArgsForLog>;

type RepeatEntry = { sig: string; resultHash: string };

function repeatCountFor(history: readonly RepeatEntry[]): number {
  if (history.length === 0) return 0;
  const last = history[history.length - 1];
  let identicalTailCount = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].sig === last.sig && history[i].resultHash === last.resultHash) {
      identicalTailCount++;
    } else {
      break;
    }
  }

  let twoStepCycleCount = 0;
  if (history.length >= 4) {
    const a = history[history.length - 2];
    const b = history[history.length - 1];
    if (a.sig !== b.sig) {
      let pairs = 0;
      for (let i = history.length - 2; i >= 0; i -= 2) {
        const curA = history[i];
        const curB = history[i + 1];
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

  return Math.max(identicalTailCount, twoStepCycleCount);
}

export function repeatWarningNote(toolName: string, count: number): string {
  const times = count === 1 ? "1 time" : `${count} times`;
  return `You have made the same ${toolName} call with the same result ${times}; repeating it will stop the run.`;
}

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
  if (rc.currentCaller?.kind === "script") {
    markDistinctProgress(rc);
    return null;
  }

  const sig = `${toolName}:${canonicalJson(formatted.logArgs)}`;
  const resultHash = sha256Hex(canonicalJson(stripEphemeralFields(output)));
  callHistory.push({ sig, resultHash });
  maybeNoteDuplicateRead(rc, toolName, sig, resultHash);

  const effectiveRepeat = repeatCountFor(callHistory);
  const prevRepeat = repeatCountFor(callHistory.slice(0, -1));
  if (effectiveRepeat === repeatedWarnCap && prevRepeat < repeatedWarnCap) {
    withLogWriteRetry("loop.warn.repeated_call", () =>
      appendEvent(
        db,
        runId,
        "loop.warn",
        { reason: "repeated_call_warning", tool: toolName, count: effectiveRepeat },
        { actor: "kernel" },
      ),
    );
    const text = repeatWarningNote(toolName, effectiveRepeat);
    if (!rc.pendingNotes.some((e) => e.item.kind === "note" && e.item.text === text)) {
      rc.pendingNotes.push({ source: "harness", item: { kind: "note", text } });
    }
  } else if (effectiveRepeat <= 1) {
    markDistinctProgress(rc);
  }

  if (effectiveRepeat >= repeatedPauseCap && !secondChance(rc, "repeated_call", `the same ${toolName} call ${effectiveRepeat} times with the same result`)) {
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
