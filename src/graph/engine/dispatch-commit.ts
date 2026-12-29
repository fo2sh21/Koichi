import { appendEvent, appendEventGuarded, cachedStatement, GuardRejected, withEventTransaction, type LogEvent } from "../../core/event-log.ts";
import { checkWritePathFence, recordFenceLost } from "../../core/lease.ts";
import { writeManifest } from "../../core/state-dir.ts";
import { hashCanonicalPath, toolOutputSource, type Reversibility, type ToolDef } from "../../tools/contracts.ts";
import { recalledTaint, type TaintLookup } from "../../context/recall/taint.ts";
import type { Verdict } from "../../gateway/gateway.ts";
import { appendToolResult, noteAppended } from "./provider-turn.ts";
import { capEventOutput, fitOutputToBlob } from "./event-output-cap.ts";
import { safeReadRun, withLogWriteRetry } from "./log-retry.ts";
import { releaseActiveLeaseSafe } from "./outcomes.ts";
import type { TranscriptItem } from "../../core/transcript.ts";
import type { RunContext } from "./run-context.ts";
import type { GraphRunOutcome } from "./types.ts";
import type { ToolDispatchResult } from "../runtime.ts";

export function commitToolResult(input: {
  rc: RunContext;
  def: ToolDef;
  verdict: Verdict;
  nodeId: string;
  toolName: string;
  args?: unknown;
  output: unknown;
  effectiveReversibility: Reversibility;
  approvalToUse: string | undefined;
  proposalEventId: number;
  approvedEv: LogEvent;
  toolCallId: string | undefined;
  taintLookup?: TaintLookup;
}): { resEv: LogEvent; external: boolean } | { result: ToolDispatchResult; earlyReturn: GraphRunOutcome } {
  const { rc, def, verdict, nodeId, toolName, args, effectiveReversibility, approvalToUse, proposalEventId, approvedEv, toolCallId, taintLookup } = input;
  const output = fitOutputToBlob(input.output);
  const src = toolOutputSource(def, args);
  const external = src === "external" || recalledTaint(rc.db, rc.runId, toolName, args, taintLookup) !== null;
  const { db, opts, runId, stateMap } = rc;
  const targetHash = verdict.abs ? hashCanonicalPath(verdict.abs) : null;
  const resultEffectClass = verdict.effectiveEffectClass ?? def.effectClass ?? "read";
  // Only effects need the unscrubbed path: the verifier and rollback skip effectClass "read" results.
  const targetManifestRef =
    verdict.abs && opts.stateDir && resultEffectClass !== "read" ? writeManifest(opts.stateDir, { abs: verdict.abs }) : null;
  // Fence and status are checked inside the tool.result transaction so neither can change in between.
  let fenceLost: { nonce: string; detail: string } | null = null;
  let liveStatus: string | null = null;
  let resEv: LogEvent;
  try {
    let okItems: TranscriptItem[] = [];
    resEv = withLogWriteRetry("tool.result.ok", () =>
      withEventTransaction(db, () => {
        const ev = appendEventGuarded(
          db,
          runId,
          "tool.result",
          {
            nodeId,
            proposalId: proposalEventId,
            approvedEventId: approvedEv.id,
            tool: toolName,
            effectClass: resultEffectClass,
            reversibility: effectiveReversibility,
            targetHash,
            targetManifestRef,
            humanApprovalId: approvalToUse ?? null,
            ...(opts.envelopeDefersToTable === true && verdict.verdict === "allow" ? { policyAllowed: true } : {}),
            ok: true,
            output: capEventOutput(db, output),
            ...(rc.currentCaller?.kind === "script" ? { caller: rc.currentCaller } : {}),
          },
          { parentId: approvedEv.id, actor: "tool" },
          () => {
            if (def.tier !== "read" && rc.activeLease) {
              const fence = checkWritePathFence(db, runId, rc.activeLease);
              if (!fence.ok) {
                fenceLost = { nonce: fence.nonce, detail: fence.detail };
                return fence.detail;
              }
            }
            const liveRunRow = cachedStatement(db, "SELECT status FROM runs WHERE id = ?").get(runId) as {
              status: string;
            } | null;
            if (liveRunRow && ["interrupted", "cancelled", "failed", "timed_out", "done_unverified"].includes(liveRunRow.status)) {
              liveStatus = liveRunRow.status;
              return liveRunRow.status;
            }
            return null;
          },
        );
        okItems = toolCallId ? appendToolResult(rc, toolCallId, true, output, external ? "external" : src, def.fold) : [];
        return ev;
      }),
    );
    noteAppended(rc, okItems);
  } catch (err) {
    if (!(err instanceof GuardRejected)) throw err;
    const lost = fenceLost as { nonce: string; detail: string } | null;
    if (lost) {
      const fence = recordFenceLost(db, runId, lost.nonce, lost.detail, approvedEv.id, proposalEventId);
      releaseActiveLeaseSafe(rc);
      const early: GraphRunOutcome = {
        runId,
        status: "failed",
        terminal: true,
        reason: "lease_superseded",
        state: Object.fromEntries(stateMap.entries()),
        events: safeReadRun(db, runId),
      };
      return {
        result: { ok: false, error: fence.reason, earlyOutcome: early },
        earlyReturn: early,
      };
    }
    const status = liveStatus as unknown as string;
    if (def.tier !== "read") {
      try {
        withLogWriteRetry("unconfirmed_effect.status", () =>
          appendEvent(
            db,
            runId,
            "unconfirmed_effect",
            {
              approvedEventId: approvedEv.id,
              proposalId: proposalEventId,
              tool: toolName,
              reason: `run_status_${status}_during_execution`,
            },
            { parentId: approvedEv.id, actor: "kernel" },
          ),
        );
      } catch {}
    }
    const early: GraphRunOutcome = {
      runId,
      status: status as GraphRunOutcome["status"],
      terminal: true,
      reason: status,
      state: Object.fromEntries(stateMap.entries()),
      events: safeReadRun(db, runId),
    };
    return {
      result: { ok: false, error: `run became ${status}`, earlyOutcome: early },
      earlyReturn: early,
    };
  }
  return { resEv, external };
}
