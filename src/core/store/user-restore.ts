import { join } from "node:path";
import type { SqlDb as Database } from "../sqlite.ts";
import {
  appendEvent,
  getRollbackIntervals,
  isSeqRolledBack,
  readRun,
  withEventTransaction,
  type LogEvent,
} from "../event-log.ts";
import { acquireWorkspaceLease, releaseWorkspaceLease } from "../lease.ts";
import { defaultRegistry, type ToolRegistry } from "../../tools/registry.ts";
import { hashCanonicalPath, rootRealOf } from "../../tools/contracts.ts";
import type { ConstraintSpec } from "../../gateway/gateway.ts";
import { sessionTurnRuns } from "../session-projections.ts";
import { defaultStateDir } from "../state-dir.ts";
import { createTreeCheckpoint } from "../checkpoints.ts";
import {
  loadCompensationContext,
  runCompensations,
  type CompensableEvent,
  type NodeCompensatorFn,
} from "../compensations.ts";
import { acquireStoreShared } from "./store-lease.ts";
import { snapshotWorkspace } from "./snapshot.ts";
import { findExternalEdits, recordExternalEditCheckpoint } from "./external-edits.ts";
import { planRestore } from "./restore-plan.ts";
import { deleteJournal, newJournalId, writeJournal, type RestoreJournal } from "./restore-journal.ts";
import { applyJournal, preflightOps, RestoreConflictError, RestoreLockedError } from "./restore-apply.ts";
import { isCaseInsensitiveRoot } from "./restore-paths.ts";

export interface UserRestoreOptions {
  projectRoot: string;
  allowedRoots?: readonly string[];
  stateDir?: string;
  harnessRoot?: string;
  force?: boolean;
  humanApprovalId?: string;
  constraints?: readonly ConstraintSpec[];
  nodeCompensators?: ReadonlyMap<string, NodeCompensatorFn>;
  registry?: ToolRegistry;
}

export interface UserRestoreResult {
  ok: boolean;
  blocked?: boolean;
  reason?: string;
  externalEdit?: { checkpointId: number; paths: string[] };
  journalId?: string;
  restoredPaths?: string[];
  notRestored?: string[];
  compensationLines?: string[];
}

interface TargetCheckpoint {
  runId: string;
  label: string;
  seq: number;
  treeRef: string;
}

function loadTarget(db: Database, checkpointId: number): TargetCheckpoint | null {
  const row = db
    .query(
      "SELECT c.run_id, c.label, c.reversible, c.expired_at, c.tree_ref, e.seq FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.id = ?",
    )
    .get(checkpointId) as {
    run_id: string;
    label: string;
    reversible: number;
    expired_at: string | null;
    tree_ref: string | null;
    seq: number;
  } | null;
  if (!row) throw new Error(`checkpoint ${checkpointId} not found`);
  if (!row.tree_ref) return null;
  return { runId: row.run_id, label: row.label, seq: row.seq, treeRef: row.tree_ref };
}

function targetBlockReason(db: Database, checkpointId: number): string | null {
  const row = db.query("SELECT reversible, expired_at FROM checkpoints WHERE id = ?").get(checkpointId) as {
    reversible: number;
    expired_at: string | null;
  } | null;
  if (!row) return `checkpoint ${checkpointId} not found`;
  if (row.reversible === 0) return `checkpoint ${checkpointId} is marked irreversible`;
  if (row.expired_at !== null && row.expired_at !== undefined) return `checkpoint ${checkpointId} expired`;
  return null;
}

function laterRunCutSeq(db: Database, runId: string): number {
  const rows = db
    .query("SELECT c.label, e.seq FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.run_id = ? ORDER BY c.id ASC")
    .all(runId) as { label: string | null; seq: number }[];
  return rows.find((r) => !(r.label ?? "").startsWith("PRE_RESTORE_"))?.seq ?? -1;
}

export async function restoreSessionToCheckpoint(
  db: Database,
  sessionId: string,
  checkpointId: number,
  opts: UserRestoreOptions,
): Promise<UserRestoreResult | null> {
  const target = loadTarget(db, checkpointId);
  if (target === null) return null;
  const registry = opts.registry ?? defaultRegistry();
  const stateDir = opts.stateDir ?? defaultStateDir();

  const emitBlocked = (reason: string, extra: Record<string, unknown> = {}): UserRestoreResult => {
    appendEvent(db, target.runId, "rollback.blocked", { checkpointId, reason, ...extra }, { actor: "kernel" });
    return { ok: false, blocked: true, reason };
  };

  const turns = sessionTurnRuns(db, sessionId);
  const targetTurn = turns.find((t) => t.runId === target.runId);
  if (!targetTurn) throw new Error(`checkpoint ${checkpointId} is not in session ${sessionId}`);

  const targetBlock = targetBlockReason(db, checkpointId);
  if (targetBlock) return emitBlocked(targetBlock);

  const ckptTurn = targetTurn.turn;
  const affected = turns.filter((t) => t.turn >= ckptTurn).sort((a, b) => a.turn - b.turn);
  const cutSeqs = new Map<string, number>();
  for (const t of affected) cutSeqs.set(t.runId, t.runId === target.runId ? target.seq : laterRunCutSeq(db, t.runId));

  const runEvents = new Map<string, LogEvent[]>();
  const runComps = new Map<string, CompensableEvent[]>();
  for (const t of affected) {
    const events = readRun(db, t.runId);
    runEvents.set(t.runId, events);
    const intervals = getRollbackIntervals(events);
    const afterSeq = cutSeqs.get(t.runId) ?? -1;
    const comps: CompensableEvent[] = [];
    for (const e of events) {
      if (e.seq <= afterSeq || isSeqRolledBack(e.seq, intervals)) continue;
      if (e.kind === "unconfirmed_effect") {
        return emitBlocked(`post-checkpoint unconfirmed_effect (event ${e.id}) blocks rewind`);
      }
      if (e.kind !== "tool.result") continue;
      let p: {
        ok?: unknown;
        nodeId?: unknown;
        tool?: unknown;
        reversibility?: unknown;
        output?: unknown;
      };
      try {
        p = JSON.parse(e.payload) as typeof p;
      } catch {
        continue;
      }
      if (p.ok !== true) continue;
      const toolName = typeof p.tool === "string" ? p.tool : "unknown";
      const def = registry.tools.get(toolName);
      if (def?.tier === "read" || toolName === "read_file") continue;
      const rev = (typeof p.reversibility === "string" ? p.reversibility : def?.reversibility ?? "reversible") as string;
      if (rev === "irreversible") {
        return emitBlocked(`post-checkpoint irreversible effect (${toolName} at seq=${e.seq}) blocks rewind`);
      }
      if (rev === "compensable") {
        comps.push({
          tool: toolName,
          nodeId: typeof p.nodeId === "string" ? p.nodeId : null,
          payload: (p.output ?? p) as CompensableEvent["payload"],
          seq: e.seq,
        });
      }
    }
    runComps.set(t.runId, comps);
  }

  const rootReal = rootRealOf(opts.projectRoot);
  if (!rootReal) throw new Error(`rewind projectRoot unreachable: ${opts.projectRoot}`);
  const lease = acquireWorkspaceLease(db, target.runId, [rootReal]);
  let storeLease: { release(): void } | null = null;
  try {
    storeLease = acquireStoreShared(stateDir);
    const now = snapshotWorkspace({
      rootReal,
      stateDir,
      harnessRoot: opts.harnessRoot,
      noCache: true,
    });

    const external = findExternalEdits(db, {
      runIds: [sessionId, ...turns.map((t) => t.runId)],
      projectRoot: opts.projectRoot,
      stateDir,
      nowTree: now.treeRef,
    });
    if (external.paths.length > 0) {
      const latestRun = affected[affected.length - 1]?.runId ?? target.runId;
      const saved = recordExternalEditCheckpoint(db, latestRun, {
        rootReal,
        stateDir,
        harnessRoot: opts.harnessRoot,
        snapshot: now,
        paths: external.paths,
      });
      const forced = opts.force === true && typeof opts.humanApprovalId === "string" && opts.humanApprovalId.length > 0;
      if (!forced) {
        const shown = external.paths.slice(0, 20).join(", ");
        const more = external.paths.length > 20 ? `, and ${external.paths.length - 20} more` : "";
        const reason = `files changed outside the agent: ${shown}${more} (saved as checkpoint ${saved.checkpointId}; the rewind can be forced)`;
        appendEvent(
          db,
          target.runId,
          "rollback.blocked",
          { checkpointId, reason: "external_edit", paths: external.paths.slice(0, 200), externalEditCheckpointId: saved.checkpointId },
          { actor: "kernel" },
        );
        return { ok: false, blocked: true, reason, externalEdit: { checkpointId: saved.checkpointId, paths: external.paths } };
      }
      appendEvent(
        db,
        target.runId,
        "ask.resolved",
        { rollbackForce: true, checkpointId, humanApprovalId: opts.humanApprovalId },
        { actor: "user" },
      );
    }

    const journalId = newJournalId();
    const preRestore = createTreeCheckpoint(db, target.runId, {
      label: `PRE_RESTORE_${checkpointId}`,
      rootReal,
      stateDir,
      harnessRoot: opts.harnessRoot,
      snapshot: now,
      preRestoreFor: checkpointId,
      journalId,
    });

    const caseInsensitive = isCaseInsensitiveRoot(rootReal);
    let plan: ReturnType<typeof planRestore>;
    try {
      plan = planRestore(stateDir, now.treeRef, target.treeRef, { caseInsensitive });
      preflightOps(stateDir, plan.ops);
    } catch (e) {
      return emitBlocked(`rewind plan failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    const journal: RestoreJournal = {
      v: 1,
      id: journalId,
      runId: target.runId,
      rootReal,
      caseInsensitive,
      preRestoreTree: now.treeRef,
      targetTree: target.treeRef,
      ops: plan.ops,
      state: "prepared",
      createdAtMs: Date.now(),
      meta: {
        sessionId,
        checkpointId,
        preRestoreCheckpointId: preRestore.checkpointId,
        preRestoreEventSeq: preRestore.seq,
        runs: affected.map((t) => ({ runId: t.runId, rolledBackAfterSeq: cutSeqs.get(t.runId) ?? -1 })),
        compensations: affected.flatMap((t) => (runComps.get(t.runId) ?? []).map((c) => ({ runId: t.runId, seq: c.seq }))),
      },
    };
    writeJournal(stateDir, journal);
    try {
      applyJournal(
        stateDir,
        journal,
        opts.harnessRoot === undefined ? {} : { harnessRoot: opts.harnessRoot },
      );
    } catch (e) {
      if (!(e instanceof RestoreConflictError) && !(e instanceof RestoreLockedError)) throw e;
      deleteJournal(stateDir, journalId);
      const reason = e instanceof RestoreConflictError ? `restore conflict at ${e.paths.join(", ")}` : `restore file locked: ${e.path}`;
      appendEvent(db, target.runId, "restore.abandoned", { journalId, touched: true, reason }, { actor: "kernel" });
      return emitBlocked(reason);
    }

    const compensationLines: string[] = [];
    for (let i = affected.length - 1; i >= 0; i--) {
      const runId = affected[i]!.runId;
      const ctx = loadCompensationContext(db, runId, runEvents.get(runId) ?? [], getRollbackIntervals(runEvents.get(runId) ?? []), {
        stateDir,
        constraints: opts.constraints,
      });
      const comps = runComps.get(runId) ?? [];
      for (let k = comps.length - 1; k >= 0; k--) {
        const c = comps[k] as CompensableEvent;
        const res = await runCompensations(
          db,
          runId,
          [c],
          ctx,
          {
            projectRoot: opts.projectRoot,
            allowedRoots: opts.allowedRoots,
            stateDir,
            harnessRoot: opts.harnessRoot,
            humanApprovalId: opts.humanApprovalId,
            registry,
            nodeCompensators: opts.nodeCompensators,
          },
          new Set(),
          { journalId },
        );
        compensationLines.push(res.ok ? `compensation succeeded: ${c.tool} (seq=${c.seq})` : res.reason);
      }
    }

    const restoredPaths = journal.ops.flatMap((op) =>
      (op.kind === "rename" ? [op.from, op.path] : [op.path]).map((rel) => join(rootReal, ...rel.split("/"))),
    );
    const restoredPathHashes = restoredPaths.map((p) => hashCanonicalPath(p));
    withEventTransaction(db, () => {
      for (const t of affected) {
        appendEvent(
          db,
          t.runId,
          "checkpoint.restored",
          { checkpointId, label: target.label, restoredCount: restoredPaths.length },
          { actor: "kernel" },
        );
        appendEvent(
          db,
          t.runId,
          "rollback.completed",
          {
            checkpointId,
            rolledBackAfterSeq: cutSeqs.get(t.runId) ?? -1,
            preRestoreCheckpointId: preRestore.checkpointId,
            ...(t.runId === target.runId ? { preRestoreEventSeq: preRestore.seq } : {}),
            restoredPathHashes,
            targetTreeRef: target.treeRef,
            journalId,
          },
          { actor: "kernel" },
        );
      }
      appendEvent(
        db,
        sessionId,
        "session.rewound",
        { checkpointId, runId: target.runId, cutSeq: target.seq, restoredPaths, journalId },
        { actor: "kernel" },
      );
    });
    deleteJournal(stateDir, journalId);
    return {
      ok: true,
      journalId,
      restoredPaths,
      notRestored: plan.notRestored,
      compensationLines,
    };
  } finally {
    storeLease?.release();
    releaseWorkspaceLease(db, target.runId, lease);
  }
}
