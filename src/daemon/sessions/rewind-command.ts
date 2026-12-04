import { appendEvent, scrubSecrets } from "../../core/event-log.ts";
import { rollbackToCheckpoint } from "../../core/checkpoints.ts";
import { restoreSessionToCheckpoint } from "../../core/store/user-restore.ts";
import { formatFlags, HONESTY_SENTENCE, type IrreversibleFlag } from "../../core/irreversible-flags.ts";
import { sessionTurnRuns } from "../../core/session-projections.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import { restoreLaterRunWrites } from "./rewind-files.ts";
import { dropAuthorityOffPath } from "./rewind-authority.ts";
import { jsonRpcError } from "./errors.ts";
import { requireSession, type SessionDeps } from "./turns.ts";

export interface RewindReport {
  flags?: Pick<IrreversibleFlag, "kind" | "tool" | "seq" | "runId">[];
  honesty?: string;
}

function clean(text: string): string {
  return String(scrubSecrets(text) ?? "");
}

export async function runRewind(
  deps: SessionDeps,
  sessionId: string,
  args: string,
  opts: { force?: boolean; humanApprovalId?: string; report?: RewindReport } = {},
): Promise<string> {
  const session = requireSession(deps, sessionId);
  if (session.turn) throw jsonRpcError(ERROR_CODES.invalid_state, "/rewind refused while a turn is running");
  if (!/^\d+$/.test(args)) throw jsonRpcError(ERROR_CODES.invalid_params, "/rewind needs a checkpoint id: /rewind <checkpointId>");
  const checkpointId = Number(args);
  const ckpt = deps.db
    .query("SELECT run_id, event_id FROM checkpoints WHERE id = ?")
    .get(checkpointId) as { run_id: string; event_id: number } | null;
  if (!ckpt) throw jsonRpcError(ERROR_CODES.invalid_params, `unknown checkpoint: ${args}`);
  if (!deps.sessions.runIds(sessionId).includes(ckpt.run_id)) {
    throw jsonRpcError(ERROR_CODES.invalid_params, `checkpoint ${args} is not in session ${sessionId}`);
  }
  const journaled = await restoreSessionToCheckpoint(deps.db, sessionId, checkpointId, {
    projectRoot: session.projectRoot,
    stateDir: deps.stateDir,
    ...(opts.force !== undefined ? { force: opts.force } : {}),
    ...(opts.humanApprovalId !== undefined ? { humanApprovalId: opts.humanApprovalId } : {}),
  });
  if (journaled !== null) {
    if (!journaled.ok) {
      throw jsonRpcError(ERROR_CODES.invalid_state, `Rewind blocked: ${journaled.reason ?? "unknown reason"}`);
    }
    const lines = [`Rewound to checkpoint ${checkpointId}: restored ${journaled.restoredPaths?.length ?? 0} file(s).`];
    if ((journaled.notRestored ?? []).length > 0) lines.push(`Not restored: ${journaled.notRestored!.join(", ")}`);
    for (const line of journaled.compensationLines ?? []) lines.push(line);
    const flags = journaled.flags ?? [];
    if (flags.length > 0) {
      lines.push("Not undone:");
      for (const f of formatFlags(flags)) lines.push(`  ${f}`);
      lines.push(journaled.honesty ?? HONESTY_SENTENCE);
    }
    if (opts.report) {
      opts.report.flags = flags.map((f) => ({ kind: f.kind, tool: f.tool, seq: f.seq, runId: f.runId }));
      opts.report.honesty = journaled.honesty ?? HONESTY_SENTENCE;
    }
    dropAuthorityOffPath(deps.db, sessionId, session);
    return clean(lines.join("\n"));
  }
  const turns = sessionTurnRuns(deps.db, sessionId);
  const ckptTurn = turns.find((t) => t.runId === ckpt.run_id)?.turn ?? 0;
  const ckptEvent = deps.db.query("SELECT payload FROM events WHERE id = ?").get(ckpt.event_id) as { payload: string } | null;
  let manifestRef = "";
  try {
    manifestRef = (JSON.parse(ckptEvent?.payload ?? "{}") as { manifestRef?: unknown }).manifestRef as string;
  } catch {
    manifestRef = "";
  }
  const restored: string[] = [];
  const later = turns.filter((t) => t.turn > ckptTurn).sort((a, b) => b.turn - a.turn);
  for (const t of later) {
    const rows = deps.db
      .query("SELECT c.id, c.label, e.seq FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.run_id = ? ORDER BY c.id ASC")
      .all(t.runId) as { id: number; label: string | null; seq: number }[];
    const first = rows.find((r) => !(r.label ?? "").startsWith("PRE_RESTORE_")) ?? null;
    if (first) {
      const step = await rollbackToCheckpoint(deps.db, t.runId, first.id, {
        projectRoot: session.projectRoot,
        stateDir: deps.stateDir,
      });
      if (!step.ok) {
        throw jsonRpcError(
          ERROR_CODES.invalid_state,
          `Rewind blocked: ${step.reason ?? "unknown reason"}. Files restored before the block stay restored.`,
        );
      }
      restored.push(...(step.restoredPaths ?? []));
    }
    try {
      restored.push(
        ...restoreLaterRunWrites({
          db: deps.db,
          runId: t.runId,
          manifestRef,
          stateDir: deps.stateDir,
          ...(first ? { untilSeq: first.seq } : {}),
        }),
      );
    } catch (err) {
      throw jsonRpcError(
        ERROR_CODES.invalid_state,
        `Rewind blocked: ${(err as Error).message}. Files restored before the block stay restored.`,
      );
    }
  }
  const rolled = await rollbackToCheckpoint(deps.db, ckpt.run_id, checkpointId, {
    projectRoot: session.projectRoot,
    stateDir: deps.stateDir,
  });
  if (!rolled.ok) {
    throw jsonRpcError(
      ERROR_CODES.invalid_state,
      `Rewind blocked: ${rolled.reason ?? "unknown reason"}. Files restored before the block stay restored.`,
    );
  }
  restored.push(...(rolled.restoredPaths ?? []));
  const ckptSeq = deps.db.query("SELECT seq FROM events WHERE id = ?").get(ckpt.event_id) as { seq: number } | null;
  const cutSeq = ckptSeq?.seq ?? -1;
  appendEvent(
    deps.db,
    sessionId,
    "session.rewound",
    { checkpointId, runId: ckpt.run_id, cutSeq, restoredPaths: restored },
    { actor: "kernel" },
  );
  dropAuthorityOffPath(deps.db, sessionId, session);
  return clean(`Rewound to checkpoint ${checkpointId}: restored ${restored.length} file(s).`);
}
