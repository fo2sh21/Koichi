import { acquireWorkspaceLease, WorkspaceLeaseConflictError } from "../../core/lease.ts";
import { discardStagingPayload } from "../../core/state-dir.ts";
import type { Verdict } from "../../gateway/gateway.ts";
import { isFilesystemRootReal } from "../../tools/contracts.ts";
import type { ToolDef } from "../../tools/contracts.ts";
import type { ToolDispatchResult } from "../runtime.ts";
import { failRunWithReason, releaseActiveLeaseSafe, saveCursorAndPause } from "./outcomes.ts";
import type { RunContext } from "./run-context.ts";
import type { CursorFrame, GraphRunOutcome, PendingProposalState } from "./types.ts";

export function ensureWorkspaceLease(input: {
  rc: RunContext;
  def: ToolDef;
  verdict: Verdict;
  nodeId: string;
  toolName: string;
  isDeferred: boolean;
  deferredProposalId: number | undefined;
  proposalEventId: number | undefined;
  nextNodeAfterPending: string | null;
  frames: CursorFrame[];
  stageDeferredIfNeeded: () => void;
  buildPendingState: () => PendingProposalState;
}): { result: ToolDispatchResult; earlyReturn: GraphRunOutcome } | null {
  const { rc, def, verdict, nodeId, toolName, isDeferred, deferredProposalId, proposalEventId, nextNodeAfterPending, frames, stageDeferredIfNeeded, buildPendingState } = input;
  const { db, opts, runId, desugared } = rc;
  if (def.tier !== "read" && opts.stateDir) {
    const expandRoot = verdict.autoRoot ?? verdict.matchedRootReal;
    const needsAcquire = !rc.activeLease;
    const needsExpand =
      Boolean(rc.activeLease && expandRoot) &&
      !rc.activeLease!.locks.some((l) => l.rootReal === expandRoot);
    if (needsAcquire || needsExpand) {
      const existingRoots = rc.activeLease ? rc.activeLease.locks.map((l) => l.rootReal) : [];
      const initialRoots = [opts.projectRoot, ...(opts.outsideRootPolicy?.allowedRoots ?? [])].filter((r) => !isFilesystemRootReal(r));
      const allRoots = needsExpand
        ? [...existingRoots, expandRoot!]
        : initialRoots.length > 0 ? initialRoots : [opts.projectRoot];
      if (needsExpand) {
        releaseActiveLeaseSafe(rc);
      }
      try {
        rc.activeLease = acquireWorkspaceLease(db, runId, allRoots, { stateDir: opts.stateDir });
      } catch (err) {
        if (err instanceof WorkspaceLeaseConflictError) {
          if (desugared.tier === "auto") {
            if (isDeferred && opts.stateDir && deferredProposalId !== undefined) {
              discardStagingPayload(opts.stateDir, deferredProposalId);
            }
            const early = failRunWithReason(rc, "execution_error", err.message, proposalEventId, "lease_conflict");
            return {
              result: { ok: false, error: err.message, earlyOutcome: early },
              earlyReturn: early,
            };
          }
          stageDeferredIfNeeded();
          const early = saveCursorAndPause(
            rc,
            "awaiting-lease",
            {
              reason: err.message,
              holdingRunId: err.holdingRunId,
              holdingPid: err.holdingPid,
              root: err.rootReal,
            },
            nextNodeAfterPending,
            frames,
            buildPendingState(),
            proposalEventId,
          );
          return {
            result: { ok: false, paused: true, pauseReason: "awaiting-lease", earlyOutcome: early },
            earlyReturn: early,
          };
        }
        throw err;
      }
    }
  }
  return null;
}
