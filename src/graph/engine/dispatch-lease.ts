import { existsSync } from "node:fs";
import { WorkspaceLeaseConflictError } from "../../core/lease.ts";
import { discardStagingPayload } from "../../core/state-dir.ts";
import type { Verdict } from "../../gateway/gateway.ts";
import { isFilesystemRootReal } from "../../tools/contracts.ts";
import type { ToolDef } from "../../tools/contracts.ts";
import { readBeforeWriteReason } from "../../tools/read-set.ts";
import type { ToolDispatchResult } from "../runtime.ts";
import { acquireLeaseForRun } from "./lease-wait.ts";
import { InterruptedError } from "./log-retry.ts";
import { failRunWithReason, finishInterrupted, releaseActiveLeaseSafe, saveCursorAndPause } from "./outcomes.ts";
import { readSetForDispatch } from "./read-set-scope.ts";
import type { RunContext } from "./run-context.ts";
import type { CursorFrame, GraphRunOutcome, PendingProposalState } from "./types.ts";

// The gate compared the file with what the agent read before the wait; the run that held the project may have changed it since.
function staleAfterWait(rc: RunContext, nodeId: string, toolName: string, args: unknown, abs: string | undefined): string | null {
  if (toolName !== "write_file" && toolName !== "edit_file" && toolName !== "hashline_edit") return null;
  const readSet = readSetForDispatch(rc, nodeId);
  if (!readSet || !abs) return null;
  const path = (args as { path?: unknown } | null)?.path;
  return readBeforeWriteReason(readSet, toolName, typeof path === "string" ? path : "", abs, existsSync(abs));
}

function leaseNeed(rc: RunContext, def: ToolDef, verdict: Verdict): { expand: boolean; expandRoot: string | undefined } | null {
  if (def.tier === "read" || !rc.opts.stateDir) return null;
  const expandRoot = verdict.autoRoot ?? verdict.matchedRootReal;
  if (!rc.activeLease) return { expand: false, expandRoot };
  return expandRoot && !rc.activeLease.locks.some((l) => l.rootReal === expandRoot) ? { expand: true, expandRoot } : null;
}

export function mustTakeLease(rc: RunContext, def: ToolDef, verdict: Verdict): boolean {
  return leaseNeed(rc, def, verdict) !== null;
}

export async function ensureWorkspaceLease(input: {
  rc: RunContext;
  def: ToolDef;
  verdict: Verdict;
  nodeId: string;
  toolName: string;
  frozenArgs: unknown;
  isDeferred: boolean;
  deferredProposalId: number | undefined;
  proposalEventId: number | undefined;
  nextNodeAfterPending: string | null;
  frames: CursorFrame[];
  stageDeferredIfNeeded: () => void;
  buildPendingState: () => PendingProposalState;
}): Promise<{ result: ToolDispatchResult; earlyReturn: GraphRunOutcome } | { stale: string } | null> {
  const { rc, def, verdict, nodeId, toolName, isDeferred, deferredProposalId, proposalEventId, nextNodeAfterPending, frames, stageDeferredIfNeeded, buildPendingState } = input;
  const { opts, desugared } = rc;
  if (opts.stateDir) {
    const need = leaseNeed(rc, def, verdict);
    if (need) {
      const { expand: needsExpand, expandRoot } = need;
      const existingRoots = rc.activeLease ? rc.activeLease.locks.map((l) => l.rootReal) : [];
      const initialRoots = [opts.projectRoot, ...(opts.outsideRootPolicy?.allowedRoots ?? [])].filter((r) => !isFilesystemRootReal(r));
      const allRoots = needsExpand
        ? [...existingRoots, expandRoot!]
        : initialRoots.length > 0 ? initialRoots : [opts.projectRoot];
      if (needsExpand) {
        releaseActiveLeaseSafe(rc);
      }
      try {
        const { lease, waited } = await acquireLeaseForRun(rc, allRoots, opts.stateDir);
        rc.activeLease = lease;
        const stale = waited ? staleAfterWait(rc, nodeId, toolName, input.frozenArgs, verdict.abs) : null;
        if (stale) return { stale };
      } catch (err) {
        if (err instanceof InterruptedError) {
          const early = finishInterrupted(rc, err.message, proposalEventId);
          return { result: { ok: false, error: err.message, earlyOutcome: early }, earlyReturn: early };
        }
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
