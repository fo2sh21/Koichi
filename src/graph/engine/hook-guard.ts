import { appendEvent } from "../../core/event-log.ts";
import { defaultStateDir, discardStagingPayload } from "../../core/state-dir.ts";
import { askGuards, type GuardVerdict } from "../../hooks/bodyguard.ts";
import type { HookSet } from "../../hooks/set.ts";
import type { OutsideLauncher } from "../../outside/launch.ts";
import type { ToolDispatchResult } from "../runtime.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import { pushObservation } from "./observations.ts";
import { failSingleToolDirect, finishInterrupted } from "./outcomes.ts";
import { appendToolResult, noteAppended } from "./provider-turn.ts";
import type { RunContext } from "./run-context.ts";
import type { GraphRunOutcome } from "./types.ts";

export interface EngineHooks {
  readonly set: HookSet;
  readonly launcher: OutsideLauncher;
  readonly trustedFolder: boolean;
}

/** Any guard counts, whatever its tools: a refused earlier call in the group must not find later ones already run. */
export function hasActiveGuard(rc: RunContext): boolean {
  const hooks = rc.opts.hooks;
  if (!hooks) return false;
  try {
    return hooks.set.look("bodyguard").some(
      (use) => use.state === "approved" || use.state === "changed",
    );
  } catch {
    return true;
  }
}

export function modelGuardRefusalMessage(verdict: Extract<GuardVerdict, { allow: false }>): string {
  if (verdict.kind === "refused") {
    if (verdict.reason.length > 0) {
      return `A bodyguard hook refused this tool call. Reason from the hook (untrusted text):\n<untrusted-hook-reason>\n${verdict.reason}\n</untrusted-hook-reason>`;
    }
    return "A bodyguard hook refused this tool call.";
  }
  if (verdict.kind === "changed") {
    return "A bodyguard hook changed or needs attention, so this tool call was not run.";
  }
  return "A bodyguard hook broke while checking this tool call, so it was not run.";
}

export function lastEventSeq(rc: RunContext): number {
  const row = rc.db
    .query("SELECT COALESCE(MAX(seq), -1) AS s FROM events WHERE run_id = ?")
    .get(rc.runId) as { s: number } | null;
  return row?.s ?? -1;
}

export function hadLeaseWaitSince(rc: RunContext, seq: number): boolean {
  const row = rc.db
    .query(
      "SELECT 1 AS hit FROM events WHERE run_id = ? AND seq > ? AND kind = 'loop.warn' AND json_extract(payload, '$.reason') = 'lease_wait' LIMIT 1",
    )
    .get(rc.runId, seq) as { hit: number } | null;
  return row !== null;
}

export async function runBodyguards(
  rc: RunContext,
  input: {
    nodeId: string;
    toolName: string;
    args: unknown;
    path: string | null;
    proposalEventId: number;
    toolCallId?: string;
    isDeferred: boolean;
    deferredProposalId: number | undefined;
  },
): Promise<{ result: ToolDispatchResult; earlyReturn?: GraphRunOutcome } | null> {
  const hooks = rc.opts.hooks;
  if (!hooks) return null;
  const stateDir = rc.opts.stateDir ?? defaultStateDir();
  const signal = rc.opts.signal;
  let verdict: GuardVerdict;
  try {
    verdict = await askGuards(
      hooks.set,
      hooks.launcher,
      {
        sessionId: rc.opts.sessionId ?? rc.runId,
        projectRoot: rc.opts.projectRoot,
        mode: rc.opts.mode,
        tool: input.toolName,
        args: input.args,
        path: input.path,
      },
      { stateDir, ...(signal ? { signal } : {}) },
    );
  } catch (err) {
    if (signal?.aborted) {
      const msg = "interrupted while running a bodyguard hook";
      const early = finishInterrupted(rc, msg, input.proposalEventId);
      return {
        result: { ok: false, error: msg, earlyOutcome: early },
        earlyReturn: early,
      };
    }
    const detail = err instanceof Error ? err.message : String(err);
    verdict = {
      allow: false,
      hook: "bodyguard hooks",
      hash: null,
      kind: "broken",
      detail: `A bodyguard hook failed unexpectedly (${detail}), so this tool call was refused.`,
    };
  }
  if (verdict.allow) return null;

  if (input.isDeferred && rc.opts.stateDir && input.deferredProposalId !== undefined) {
    discardStagingPayload(rc.opts.stateDir, input.deferredProposalId);
  }
  const modelMsg = modelGuardRefusalMessage(verdict);
  const scriptCaller = rc.currentCaller?.kind === "script" ? { caller: rc.currentCaller } : {};
  const deniedEv = withLogWriteRetry("tool.denied.hook_guard", () => {
    appendEvent(
      rc.db,
      rc.runId,
      "loop.warn",
      {
        kind: "hook_guard",
        hook: verdict.hook,
        hash: verdict.hash,
        hookKind: verdict.kind,
        message: verdict.detail,
        ...(verdict.outputFile ? { outputFile: verdict.outputFile } : {}),
        tool: input.toolName,
        ...scriptCaller,
      },
      { parentId: input.proposalEventId, actor: "kernel" },
    );
    return appendEvent(
      rc.db,
      rc.runId,
      "tool.denied",
      {
        nodeId: input.nodeId,
        tool: input.toolName,
        reason: modelMsg,
        refusedBy: "hook",
        hook: verdict.hook,
        hookKind: verdict.kind,
        ...scriptCaller,
      },
      { parentId: input.proposalEventId, actor: "kernel" },
    );
  });
  if (input.toolCallId) {
    const items = withLogWriteRetry("tool.denied.hook_guard.result", () =>
      appendToolResult(rc, input.toolCallId!, false, `denied: ${modelMsg}`, "harness"),
    );
    noteAppended(rc, items);
  }
  pushObservation(rc.observations, { tool: input.toolName, ok: false, denied: true, error: modelMsg });
  const directFail = rc.currentCaller?.kind === "script" ? null : failSingleToolDirect(rc, input.nodeId, modelMsg, deniedEv.id);
  if (directFail) {
    return {
      result: { ok: false, denied: true, error: modelMsg, eventId: deniedEv.id, earlyOutcome: directFail },
      earlyReturn: directFail,
    };
  }
  return {
    result: { ok: false, denied: true, error: modelMsg, eventId: deniedEv.id },
  };
}
