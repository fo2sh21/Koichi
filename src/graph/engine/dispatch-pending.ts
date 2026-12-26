import { defaultStateDir, promoteStagingToBlob, writeStagingPayload } from "../../core/state-dir.ts";
import type { Caller } from "../../core/caller.ts";
import { deepFreeze } from "../../core/freeze.ts";
import type { Verdict } from "../../gateway/gateway.ts";
import type { ModelToolProposal } from "../nodes.ts";
import type { Reversibility } from "../../tools/contracts.ts";
import type { formatProposalArgsForLog } from "../../tools/write_file.ts";
import type { RunContext } from "./run-context.ts";
import type { PendingProposalState } from "./types.ts";

type FormattedProposalArgs = ReturnType<typeof formatProposalArgsForLog>;

export interface DeferredResumeMeta {
  proposalEventId: number;
  contentSha256: string;
  canonicalAbs?: string;
}

export function stageDeferredPayload(input: {
  rc: RunContext;
  verdict: Verdict;
  formatted: FormattedProposalArgs;
  frozenArgs: unknown;
  proposalEventId: number | undefined;
  deferredResumeMeta: DeferredResumeMeta | undefined;
}): void {
  const { rc, verdict, formatted, frozenArgs, proposalEventId, deferredResumeMeta } = input;
  const { opts } = rc;
  if (!deferredResumeMeta && formatted.deferred) {
    const stateDir = opts.stateDir ?? defaultStateDir();
    const rec = frozenArgs as {
      path: string;
      content: string;
      mode?: "overwrite" | "create_only";
      expectedSha256?: string;
      expectedMtimeMs?: number;
    };
    writeStagingPayload(
      stateDir,
      {
        proposalId: proposalEventId!,
        path: rec.path,
        mode: rec.mode ?? "overwrite",
        contentSha256: formatted.contentSha256!,
        content: rec.content,
        expectedSha256: rec.expectedSha256,
        expectedMtimeMs: rec.expectedMtimeMs,
      },
      {
        canonicalAbs: verdict.abs,
        harnessRootReal: opts.harnessRoot,
      },
    );
  }
}

export function buildPendingProposal(input: {
  proposalEventId: number | undefined;
  nodeId: string;
  toolName: string;
  formatted: FormattedProposalArgs;
  frozenArgs: unknown;
  isDeferred: boolean;
  deferredSha256: string | undefined;
  verdict: Verdict;
  stopReasonAfterPending: "completed" | "abstain" | "continue" | undefined;
  remainingProposals: ModelToolProposal[] | undefined;
  deferredResumeMeta: DeferredResumeMeta | undefined;
  nodeReversibility: Reversibility | undefined;
  toolCallId: string | undefined;
  caller: Caller | undefined;
}): PendingProposalState {
  const { proposalEventId, nodeId, toolName, formatted, frozenArgs, isDeferred, deferredSha256, verdict, stopReasonAfterPending, remainingProposals, deferredResumeMeta, nodeReversibility, toolCallId, caller } = input;
  return {
    proposalEventId: proposalEventId!,
    nodeId,
    tool: toolName,
    args: formatted.deferred ? formatted.logArgs : frozenArgs,
    deferred: isDeferred,
    contentSha256: deferredSha256,
    askScope: verdict.askScope,
    amendmentRequired: verdict.amendmentRequired,
    effectiveEffectClass: verdict.effectiveEffectClass,
    inProjectRoot: verdict.inProjectRoot,
    stopReasonAfterPending,
    remainingProposals,
    canonicalAbs: deferredResumeMeta?.canonicalAbs ?? verdict.abs,
    nodeReversibility,
    ...(toolCallId ? { toolCallId } : {}),
    ...(caller?.kind === "script" ? { caller } : {}),
    ...(verdict.reviewReason ? { reviewReason: verdict.reviewReason } : {}),
    ...(verdict.outsideItem ? { outsideItem: verdict.outsideItem } : {}),
  };
}

export function promoteDeferredPayload(input: {
  rc: RunContext;
  verdict: Verdict;
  frozenArgs: unknown;
  isDeferred: boolean;
  deferredSha256: string | undefined;
  deferredProposalId: number | undefined;
  deferredResumeMeta: DeferredResumeMeta | undefined;
}): unknown {
  const { rc, verdict, frozenArgs, isDeferred, deferredSha256, deferredProposalId, deferredResumeMeta } = input;
  const { opts } = rc;
  // Promote deferred >64 KiB payloads from staging ONLY after Gateway.check allows AND workspace lease succeeds.
  let effectiveArgs = frozenArgs;
  if (isDeferred && opts.stateDir && deferredProposalId !== undefined && deferredSha256) {
    const rec = frozenArgs as { content?: string; path: string };
    if (rec.content === "[deferred-over-64k]") {
      const promoted = promoteStagingToBlob(opts.stateDir, deferredProposalId, deferredSha256, {
        canonicalAbs: deferredResumeMeta?.canonicalAbs ?? verdict.abs,
        harnessRootReal: opts.harnessRoot,
      });
      effectiveArgs = deepFreeze({
        path: promoted.path,
        content: promoted.content,
        mode: promoted.mode,
        ...(promoted.expectedSha256 !== undefined ? { expectedSha256: promoted.expectedSha256 } : {}),
        ...(promoted.expectedMtimeMs !== undefined ? { expectedMtimeMs: promoted.expectedMtimeMs } : {}),
      });
    }
  }
  return effectiveArgs;
}
