import { sessionTurnRuns } from "../../core/session-projections.ts";
import { inSpan, sessionBranches, type SessionBranch } from "../../core/session-branches.ts";
import { checkpointCard } from "../../core/checkpoint-card.ts";
import { diffTrees } from "../../core/store/diff.ts";
import { setCheckpointPinned } from "../../core/store/retention.ts";
import { snapshotWorkspace } from "../../core/store/snapshot.ts";
import { rootRealOf } from "../../tools/contracts.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import { scrubSecrets } from "../../core/event-log.ts";
import { jsonRpcError } from "./errors.ts";
import { rewindRow, rowFlags, rowVerifier } from "./rewind-rows.ts";
import { requireSession, type SessionDeps } from "./turns.ts";

interface Row {
  id: number;
  run_id: string;
  label: string | null;
  irreversible: string | null;
  verifier: string | null;
  trigger: string | null;
  tree_ref: string | null;
  card: string | null;
  expired_at: string | null;
  ts: string;
  seq: number;
}

function branchOf(branches: readonly SessionBranch[], runId: string, seq: number): number | undefined {
  for (const b of branches) {
    if (b.spans.some((s) => s.runId === runId && inSpan(seq, s))) return b.id;
  }
  return undefined;
}

function branchView(b: SessionBranch) {
  return {
    branchId: b.id,
    active: b.active,
    ...(b.forkPoint?.checkpointId != null ? { forkCheckpointId: String(b.forkPoint.checkpointId) } : {}),
    tokensIn: b.tokens.input,
    tokensOut: b.tokens.output,
    costUsd: b.costUsd,
    ...(b.prompt !== null ? { prompt: String(scrubSecrets(b.prompt) ?? "").slice(0, 4000) } : {}),
    ...(b.verdict !== null ? { verdict: { ok: b.verdict.ok, label: b.verdict.label.slice(0, 64) } } : {}),
  };
}

function liveCheckpoint(deps: SessionDeps, id: number): boolean {
  const row = deps.db.query("SELECT expired_at FROM checkpoints WHERE id = ?").get(id) as { expired_at: string | null } | null;
  return row !== null && row.expired_at === null;
}

function restoreEntries(deps: SessionDeps, sessionId: string) {
  const rows = deps.db
    .query("SELECT ts, kind, payload FROM events WHERE run_id = ? AND actor = 'kernel' AND kind IN ('session.rewound', 'session.files_restored') ORDER BY seq ASC")
    .all(sessionId) as { ts: string; kind: string; payload: string }[];
  return rows.flatMap((r) => {
    try {
      const p = JSON.parse(r.payload) as { checkpointId?: unknown; mode?: unknown; restoredPaths?: unknown; preRestoreCheckpointId?: unknown };
      if (typeof p.checkpointId !== "number") return [];
      const mode = r.kind === "session.files_restored" ? "files" : p.mode === "conversation" ? "conversation" : "both";
      return [
        {
          at: r.ts,
          checkpointId: String(p.checkpointId),
          mode,
          fileCount: Array.isArray(p.restoredPaths) ? p.restoredPaths.length : 0,
          ...(typeof p.preRestoreCheckpointId === "number" && liveCheckpoint(deps, p.preRestoreCheckpointId)
            ? { undoCheckpointId: String(p.preRestoreCheckpointId) }
            : {}),
        },
      ];
    } catch {
      return [];
    }
  });
}

export function rewindList(deps: SessionDeps, p: { sessionId: string }) {
  requireSession(deps, p.sessionId);
  const runs = deps.sessions.runIds(p.sessionId);
  if (runs.length === 0) return { sessionId: p.sessionId, checkpoints: [] };
  const turnByRun = new Map(sessionTurnRuns(deps.db, p.sessionId).map((t) => [t.runId, t.turn] as const));
  const placeholders = runs.map(() => "?").join(",");
  const rows = deps.db
    .query(
      `SELECT c.id, c.run_id, c.label, c.irreversible, c.verifier, c.trigger, c.tree_ref, c.card, c.expired_at, e.ts, e.seq FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.run_id IN (${placeholders}) ORDER BY c.id DESC`,
    )
    .all(...runs) as Row[];
  const branches = sessionBranches(deps.db, p.sessionId);
  const checkpoints = rows
    .filter((r) => !(r.label ?? "").startsWith("PRE_RESTORE_"))
    .map((r) => {
      const card = checkpointCard(deps.db, deps.stateDir, r);
      const branch = branchOf(branches, r.run_id, r.seq);
      return {
        ...rewindRow(deps.db, turnByRun, r),
        flags: rowFlags(r.irreversible),
        verifier: rowVerifier(r.verifier),
        ...(r.trigger !== null ? { trigger: r.trigger } : {}),
        ...(card !== null ? { card } : {}),
        ...(branch !== undefined ? { branchId: branch } : {}),
        ...(r.expired_at !== null ? { expired: true } : {}),
      };
    });
  return {
    sessionId: p.sessionId,
    checkpoints,
    branches: branches.map(branchView),
    restores: restoreEntries(deps, p.sessionId),
  };
}

export function checkpointPin(deps: SessionDeps, p: { sessionId: string; checkpointId: string; pinned: boolean }) {
  requireSession(deps, p.sessionId);
  const row = /^\d+$/.test(p.checkpointId)
    ? (deps.db.query("SELECT run_id FROM checkpoints WHERE id = ?").get(Number(p.checkpointId)) as { run_id: string } | null)
    : null;
  if (!row || !deps.sessions.runIds(p.sessionId).includes(row.run_id)) {
    throw jsonRpcError(ERROR_CODES.invalid_params, `checkpoint ${p.checkpointId} is not in session ${p.sessionId}`);
  }
  try {
    setCheckpointPinned(deps.db, Number(p.checkpointId), p.pinned);
  } catch (e) {
    throw jsonRpcError(ERROR_CODES.invalid_state, e instanceof Error ? e.message : String(e));
  }
  return { sessionId: p.sessionId, checkpointId: p.checkpointId, pinned: p.pinned };
}

export function checkpointDiff(deps: SessionDeps, p: { sessionId: string; checkpointId: string }) {
  const session = requireSession(deps, p.sessionId);
  const row = /^\d+$/.test(p.checkpointId)
    ? (deps.db.query("SELECT run_id, tree_ref, expired_at FROM checkpoints WHERE id = ?").get(Number(p.checkpointId)) as {
        run_id: string;
        tree_ref: string | null;
        expired_at: string | null;
      } | null)
    : null;
  if (!row || !deps.sessions.runIds(p.sessionId).includes(row.run_id)) {
    throw jsonRpcError(ERROR_CODES.invalid_params, `checkpoint ${p.checkpointId} is not in session ${p.sessionId}`);
  }
  if (row.expired_at !== null) throw jsonRpcError(ERROR_CODES.invalid_state, `checkpoint ${p.checkpointId} expired`);
  if (row.tree_ref === null) throw jsonRpcError(ERROR_CODES.invalid_state, "file preview needs a checkpoint taken by store v2");
  const rootReal = rootRealOf(session.projectRoot) ?? session.projectRoot;
  const now = snapshotWorkspace({ rootReal, stateDir: deps.stateDir });
  const files = diffTrees(deps.stateDir, row.tree_ref, now.treeRef).map((c) => ({
    path: c.rel,
    change: c.before === null ? ("delete" as const) : c.after === null ? ("recreate" as const) : ("restore" as const),
  }));
  return { sessionId: p.sessionId, checkpointId: p.checkpointId, files: files.slice(0, 500), truncated: files.length > 500 };
}
