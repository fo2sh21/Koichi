import { appendEvent, finishRun } from "../../core/event-log.ts";
import { findOpenEffectApprovals } from "../../core/open-approvals.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { capturePauseSnapshot, releaseWorkspaceLease } from "../../core/lease.ts";
import { defaultStateDir, writeManifest } from "../../core/state-dir.ts";
import { verifyCompletionIntegrity } from "../verifier.ts";
import { fewerStops } from "./fewer-stops.ts";
import { syncInstructionFilesAtEnd } from "./ledger-hooks.ts";
import { safeReadRun, withLogWriteRetry } from "./log-retry.ts";
import { cloneFramesList, cloneSubStackFrame, stampUncompletedFramesIfDone, type RunContext } from "./run-context.ts";
import type { CursorFrame, GraphRunOutcome, PendingProposalState, PendingSubgraphState, PersistedGraphState, SubgraphStackFrame } from "./types.ts";
import { DESUGAR_VERSION } from "../desugar-version.ts";

export function releaseActiveLeaseSafe(rc: RunContext): void {
  const { db, runId } = rc;
  if (rc.activeLease) {
    const toRelease = rc.activeLease;
    rc.activeLease = null;
    releaseWorkspaceLease(db, runId, toRelease);
  }
}

export function saveCursorAndPause(
  rc: RunContext,
  pauseReason: string,
  summaryPayload: Record<string, unknown>,
  currentNodeId: string | null,
  frames: CursorFrame[],
  pendingProposal: PendingProposalState | null,
  parentEventId?: number | null,
  pendingSubgraph?: PendingSubgraphState | null,
  pendingUnverifiedEventIds?: number[] | null,
): GraphRunOutcome {
  const { db, opts, runId, persisted, stateMap, observations, trackedPaths, callHistory, repairCounts, activeSubgraphs } = rc;
  let savedTopNodeId = currentNodeId;
  let savedTopFrames = frames;
  let savedSubgraphStack: SubgraphStackFrame[] | undefined;
  if (activeSubgraphs.length > 0) {
    savedSubgraphStack = activeSubgraphs.map(cloneSubStackFrame);
    const top = savedSubgraphStack[savedSubgraphStack.length - 1];
    top.currentNodeId = currentNodeId;
    top.frames = cloneFramesList(frames);
    savedTopNodeId = savedSubgraphStack[0].parentCurrentNodeId;
    savedTopFrames = cloneFramesList(savedSubgraphStack[0].parentFrames);
  }
  const stamped = stampUncompletedFramesIfDone(savedTopFrames, savedSubgraphStack, stateMap.get("done") === true);
  savedTopFrames = stamped.topFrames;
  savedSubgraphStack = stamped.subgraphStack;
  const nextPersisted: PersistedGraphState = {
    v: 2,
    desugarVersion: persisted.desugarVersion ?? DESUGAR_VERSION,
    runId,
    manifest: persisted.manifest,
    registrySnapshot: persisted.registrySnapshot,
    ...((rc.prefix?.stored ? rc.prefix.ref : persisted.prefixRef) ? { prefixRef: rc.prefix?.stored ? rc.prefix.ref : persisted.prefixRef } : {}),
    ...((rc.sessionId ?? persisted.sessionId) ? { sessionId: rc.sessionId ?? persisted.sessionId } : {}),
    planEnvelope: rc.currentEnvelope,
    ...(Object.keys(rc.readSet).length > 0 ? { readSet: { ...rc.readSet } } : {}),
    ...(rc.modelWritten.size > 0 ? { modelWritten: [...rc.modelWritten] } : {}),
    ...(rc.todo.length > 0 ? { todo: rc.todo.map((t) => ({ ...t })) } : {}),
    ...(rc.pendingToolsets.length > 0 ? { pendingToolsets: [...rc.pendingToolsets] } : {}),
    ...(rc.activeToolsets.length > 0 ? { activeToolsets: [...rc.activeToolsets] } : {}),
    ...(persisted.promptParts && persisted.promptParts.length > 0
      ? { promptParts: persisted.promptParts.map((p) => ({ text: p.text, origin: p.origin, ...(p.program !== undefined ? { program: p.program } : {}) })) }
      : {}),
    cursor: {
      currentNodeId: savedTopNodeId,
      frames: savedTopFrames,
      stateEntries: Array.from(stateMap.entries()),
      observations,
      trackedPaths: Array.from(trackedPaths),
      consecutiveFailures: rc.consecutiveFailures,
      callHistory,
      repairCounts: Array.from(repairCounts.entries()),
      pendingProposal,
      pendingSubgraph: pendingSubgraph ?? null,
      ...(savedSubgraphStack ? { subgraphStack: savedSubgraphStack } : {}),
      pendingUnverifiedEventIds: pendingUnverifiedEventIds ?? null,
    },
  };
  const stateDir = opts.stateDir ?? defaultStateDir();
  const planRef = writeManifest(stateDir, nextPersisted);
  withLogWriteRetry("plan.state.pause", () =>
    appendEvent(db, runId, "plan.state", { planRef }, { actor: "kernel" }),
  );
  withLogWriteRetry("capturePauseSnapshot", () =>
    capturePauseSnapshot(db, runId, Array.from(trackedPaths), stateDir, opts.harnessRoot),
  );
  releaseActiveLeaseSafe(rc);
  withLogWriteRetry("finishRun.paused", () =>
    finishRun(
      db,
      runId,
      "run.paused",
      { ...summaryPayload, reason: pauseReason },
      "paused",
      { parentId: parentEventId ?? null, actor: "kernel" },
    ),
  );
  return {
    runId,
    status: "paused",
    terminal: false,
    pauseReason,
    ...(pendingUnverifiedEventIds ? { unverifiedEventIds: pendingUnverifiedEventIds } : {}),
    state: Object.fromEntries(stateMap.entries()),
    events: safeReadRun(db, runId),
  };
}

export function finishInterrupted(
  rc: RunContext,
  reason?: string,
  parentEventId?: number | null,
): GraphRunOutcome {
  const { db, runId, stateMap } = rc;
  releaseActiveLeaseSafe(rc);
  const row = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
  if (row && !["succeeded", "failed", "cancelled", "timed_out", "interrupted", "done_unverified"].includes(row.status)) {
    const stoppedByProgram = rc.opts.stoppedByProgram?.();
    const payload = { ...(reason ? { reason } : {}), ...(stoppedByProgram !== undefined ? { program: stoppedByProgram } : {}) };
    withLogWriteRetry("interrupt.close_tool_calls", () => closeOpenToolCalls(db, runId));
    withLogWriteRetry("finishRun.interrupted", () =>
      finishRun(
        db,
        runId,
        "run.interrupted",
        payload,
        "interrupted",
        { parentId: parentEventId ?? null, actor: "kernel" },
      ),
    );
  }
  return {
    runId,
    status: "interrupted",
    terminal: true,
    ...(reason ? { reason } : {}),
    state: Object.fromEntries(stateMap.entries()),
    events: safeReadRun(db, runId),
  };
}

export function failRunWithReason(
  rc: RunContext,
  reason: string,
  detail?: string,
  parentEventId?: number | null,
  subReason?: string,
): GraphRunOutcome {
  const { db, runId, stateMap } = rc;
  releaseActiveLeaseSafe(rc);
  const row = db.query("SELECT status FROM runs WHERE id = ?").get(runId) as { status: string } | null;
  if (row && !["succeeded", "failed", "cancelled", "timed_out", "interrupted", "done_unverified"].includes(row.status)) {
    withLogWriteRetry("finishRun.failed", () =>
      finishRun(
        db,
        runId,
        "run.failed",
        { reason, ...(subReason ? { subReason } : {}), ...(detail ? { detail } : {}) },
        "failed",
        { parentId: parentEventId ?? null, actor: "kernel" },
      ),
    );
  }
  return {
    runId,
    status: "failed",
    terminal: true,
    reason,
    ...(subReason ? { subReason } : {}),
    state: Object.fromEntries(stateMap.entries()),
    events: safeReadRun(db, runId),
  };
}

export function failSingleToolDirect(
  rc: RunContext,
  nodeId: string,
  reason: string,
  eventId: number,
): GraphRunOutcome | null {
  if (rc.activeSubgraphs.length > 0 || rc.desugared.tier !== "direct") return null;
  const node = rc.desugared.nodes.get(nodeId);
  if (!node || (node.kind !== "retrieve" && node.kind !== "act")) return null;
  let toolNodes = 0;
  for (const n of rc.desugared.nodes.values()) {
    if (n.kind === "retrieve" || n.kind === "act") {
      toolNodes++;
      if (toolNodes > 1) return null;
    }
  }
  if (toolNodes !== 1) return null;
  if ((rc.desugared.edgesByFrom.get(nodeId) ?? []).some((e) => e.when === "fail")) return null;
  return failRunWithReason(rc, reason, undefined, eventId);
}

export function finishDoneUnverified(
  rc: RunContext,
  reason: string | undefined,
  unverifiedEventIds: number[],
  detail?: string,
): GraphRunOutcome {
  const { db, runId, stateMap } = rc;
  releaseActiveLeaseSafe(rc);
  syncInstructionFilesAtEnd(rc);
  withLogWriteRetry("finishRun.done_unverified", () =>
    finishRun(
      db,
      runId,
      "run.done_unverified",
      { reason, unverifiedEventIds, ...(detail ? { detail } : {}) },
      "done_unverified",
      { actor: "kernel" },
    ),
  );
  return {
    runId,
    status: "done_unverified",
    terminal: true,
    reason,
    unverifiedEventIds,
    state: Object.fromEntries(stateMap.entries()),
    events: safeReadRun(db, runId),
  };
}

export function completeRunOrAwaitUnverified(
  rc: RunContext,
  nodeId: string | null,
  summary: string,
  frames: CursorFrame[],
): GraphRunOutcome {
  const { db, opts, runId, desugared, stateMap } = rc;
  const integrity = verifyCompletionIntegrity(db, runId, opts.stateDir, { tier: desugared.tier });
  const openTodos = rc.todo.filter((t) => t.status !== "done");
  const todoDetail = openTodos.length > 0 ? `open todos: ${openTodos.map((t) => `[${t.status}] ${t.content}`).join("; ")}` : null;
  if (!integrity.ok) {
    if (desugared.tier === "auto" || fewerStops(rc)) {
      const detail = todoDetail ? `${integrity.reason}; ${todoDetail}` : integrity.reason;
      return finishDoneUnverified(rc, "unverified_effect", integrity.unverifiedEventIds ?? [], detail);
    }
    return saveCursorAndPause(
      rc,
      "awaiting-ask",
      {
        question:
          "Run has unverified active effects; pass humanApprovalId to confirm or rejectUnverified=true to fail",
        unverifiedEventIds: integrity.unverifiedEventIds ?? [],
      },
      null,
      frames,
      null,
      null,
      null,
      integrity.unverifiedEventIds ?? [],
    );
  }

  if (todoDetail) return finishDoneUnverified(rc, "open_todos", [], todoDetail);

  releaseActiveLeaseSafe(rc);
  syncInstructionFilesAtEnd(rc);
  withLogWriteRetry("finishRun.completed", () =>
    finishRun(
      db,
      runId,
      "run.completed",
      { ...(nodeId ? { nodeId } : {}), summary },
      "succeeded",
      { actor: "kernel" },
    ),
  );
  return {
    runId,
    status: "succeeded",
    terminal: true,
    state: Object.fromEntries(stateMap.entries()),
    events: safeReadRun(db, runId),
  };
}

type Row = { id: number; parent_id: number | null; kind: string; payload: string };

function parse(payload: string): Record<string, unknown> {
  try {
    return JSON.parse(payload) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function closeOpenToolCalls(db: Database, runId: string): void {
  const rows = db
    .query(
      "SELECT id, parent_id, kind, payload FROM events WHERE run_id = ? AND kind IN ('tool.proposed', 'tool.approved', 'tool.result', 'tool.denied', 'action.held', 'unconfirmed_effect') ORDER BY seq ASC",
    )
    .all(runId) as Row[];
  const proposals = new Map<number, Record<string, unknown>>();
  const approvedFor = new Map<number, number>();
  const proposalOfApproved = new Map<number, number>();
  const closed = new Set<number>();
  for (const r of rows) {
    const p = parse(r.payload);
    if (r.kind === "tool.proposed") {
      proposals.set(r.id, p);
    } else if (r.kind === "tool.approved") {
      const propId = typeof p.proposalId === "number" ? p.proposalId : r.parent_id;
      if (typeof propId === "number") {
        approvedFor.set(propId, r.id);
        proposalOfApproved.set(r.id, propId);
      }
    } else {
      if (typeof p.proposalId === "number") closed.add(p.proposalId);
      if (typeof r.parent_id === "number") {
        closed.add(proposalOfApproved.get(r.parent_id) ?? r.parent_id);
      }
    }
  }
  const openByApprovedId = new Map(
    findOpenEffectApprovals(rows.filter((r) => r.kind !== "tool.proposed")).map((o) => [o.id, o]),
  );
  for (const [id, p] of proposals) {
    if (closed.has(id)) continue;
    const approvedId = approvedFor.get(id);
    const open = typeof approvedId === "number" ? openByApprovedId.get(approvedId) : undefined;
    if (open) {
      appendEvent(
        db,
        runId,
        "unconfirmed_effect",
        {
          approvedEventId: open.id,
          proposalId: open.proposalId ?? id,
          tool: open.tool,
          effectClass: open.effectClass,
          reason: "interrupted_in_flight_mutation",
          ...(p.caller ? { caller: p.caller } : {}),
        },
        { parentId: open.id, actor: "kernel" },
      );
      continue;
    }
    appendEvent(
      db,
      runId,
      "tool.result",
      {
        ...(typeof p.nodeId === "string" ? { nodeId: p.nodeId } : {}),
        proposalId: id,
        tool: typeof p.tool === "string" ? p.tool : "unknown",
        ok: false,
        reason: "interrupted",
        ...(p.caller ? { caller: p.caller } : {}),
      },
      { parentId: approvedFor.get(id) ?? id, actor: "kernel" },
    );
  }
}
