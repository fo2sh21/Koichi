import { appendEvent } from "../../core/event-log.ts";
import { backgroundHandleDone } from "../../tools/run_cmd/background.ts";
import {
  diffPolicySnapshot,
  dropBackgroundPolicyWatch,
  pendingBackgroundPolicyWatches,
  revertPolicyTamper,
  type PolicySnapshot,
  type PolicyTamper,
} from "../../tools/run_cmd/policy-tamper.ts";
import { withLogWriteRetry } from "./log-retry.ts";
import type { RunContext } from "./run-context.ts";

function selfConfigBlockedReason(paths: readonly string[]): string {
  return `run_cmd modified policy file(s) without human approval: ${paths.join(", ")}`;
}

export function handleRunCmdPolicyTamper(input: {
  rc: RunContext;
  nodeId: string;
  toolName: string;
  proposalEventId: number | undefined;
  approvedEventId: number;
  snap: PolicySnapshot;
  humanApproved: boolean;
  handle?: string;
}): PolicyTamper[] {
  const { rc, nodeId, toolName, proposalEventId, approvedEventId, snap, humanApproved, handle } = input;
  if (humanApproved) return [];
  let tamper: PolicyTamper[] = [];
  try {
    tamper = diffPolicySnapshot(snap);
  } catch {
    return [];
  }
  if (tamper.length === 0) return [];
  revertPolicyTamper(snap, tamper);
  const paths = tamper.map((t) => t.path);
  withLogWriteRetry("self_config_blocked", () =>
    appendEvent(
      rc.db,
      rc.runId,
      "self_config_blocked",
      {
        nodeId,
        proposalId: proposalEventId,
        approvedEventId,
        tool: toolName,
        ...(handle !== undefined ? { handle, background: true } : {}),
        paths,
        restored: true,
        reason: selfConfigBlockedReason(paths),
      },
      { parentId: approvedEventId, actor: "kernel" },
    ),
  );
  return tamper;
}

export function drainBackgroundPolicyTamper(rc: RunContext): void {
  for (const { handle, watch } of pendingBackgroundPolicyWatches()) {
    if (watch.runId !== rc.runId) {
      dropBackgroundPolicyWatch(handle);
      continue;
    }
    if (watch.humanApproved) {
      if (backgroundHandleDone(handle) !== false) dropBackgroundPolicyWatch(handle);
      continue;
    }
    let tamper: PolicyTamper[] = [];
    try {
      tamper = diffPolicySnapshot(watch.snap);
    } catch {
      if (backgroundHandleDone(handle) !== false) dropBackgroundPolicyWatch(handle);
      continue;
    }
    const toReport = tamper.length > 0 ? tamper : watch.exitTamper;
    if (tamper.length > 0) revertPolicyTamper(watch.snap, tamper);
    if (toReport.length > 0 && !watch.eventLogged) {
      const paths = toReport.map((t) => t.path);
      withLogWriteRetry("self_config_blocked.bg", () =>
        appendEvent(
          rc.db,
          rc.runId,
          "self_config_blocked",
          {
            tool: "run_cmd",
            handle,
            background: true,
            paths,
            restored: true,
            reason: selfConfigBlockedReason(paths),
          },
          { actor: "kernel" },
        ),
      );
      watch.eventLogged = true;
    }
    if (backgroundHandleDone(handle) !== false) dropBackgroundPolicyWatch(handle);
  }
}
