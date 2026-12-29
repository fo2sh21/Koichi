import { appendEvent, scrubSecrets } from "../../core/event-log.ts";
import { rollbackToCheckpoint } from "../../core/checkpoints.ts";
import { restoreSessionToCheckpoint } from "../../core/store/user-restore.ts";
import { formatFlags, HONESTY_SENTENCE, type IrreversibleFlag } from "../../core/irreversible-flags.ts";
import { sessionTurnRuns } from "../../core/session-projections.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import type { SessionRecord } from "./store.ts";
import { restoreLaterRunWrites } from "./rewind-files.ts";
import { dropAuthorityOffPath } from "./rewind-authority.ts";
import { sessionBranches } from "../../core/session-branches.ts";
import { jsonRpcError } from "./errors.ts";
import { assertNotBusy, requireSession, sessionRegistry, type SessionDeps } from "./turns.ts";
import { waitProjectSettleJanitors } from "./hook-turns.ts";

export type RewindMode = "both" | "conversation" | "files";

export interface RewindReport {
  flags?: Pick<IrreversibleFlag, "kind" | "tool" | "seq" | "runId">[];
  honesty?: string;
  prompt?: string;
}

export interface RewindOptions {
  force?: boolean;
  humanApprovalId?: string;
  report?: RewindReport;
  mode?: RewindMode;
  keepExternal?: boolean;
}

function abandonedPrompt(deps: SessionDeps, sessionId: string, before: number, report: RewindReport | undefined): void {
  if (!report) return;
  const branches = sessionBranches(deps.db, sessionId);
  if (branches.length <= before) return;
  const prompt = branches[branches.length - 1]!.prompt;
  if (prompt !== null) report.prompt = String(scrubSecrets(prompt) ?? "").slice(0, 4000);
}

function rewindConversation(
  deps: SessionDeps,
  sessionId: string,
  checkpointId: number,
  ckpt: { run_id: string; event_id: number },
  report?: RewindReport,
): string {
  const session = requireSession(deps, sessionId);
  const before = sessionBranches(deps.db, sessionId).length;
  const seq = deps.db.query("SELECT seq FROM events WHERE id = ?").get(ckpt.event_id) as { seq: number } | null;
  appendEvent(
    deps.db,
    sessionId,
    "session.rewound",
    { checkpointId, runId: ckpt.run_id, cutSeq: seq?.seq ?? -1, restoredPaths: [], mode: "conversation" },
    { actor: "kernel" },
  );
  dropAuthorityOffPath(deps.db, sessionId, session);
  abandonedPrompt(deps, sessionId, before, report);
  return clean(`Rewound the conversation to checkpoint ${checkpointId}; files unchanged.`);
}

function clean(text: string): string {
  return String(scrubSecrets(text) ?? "");
}

export async function runRewind(
  deps: SessionDeps,
  sessionId: string,
  args: string,
  opts: RewindOptions = {},
): Promise<string> {
  const session = requireSession(deps, sessionId);
  await waitProjectSettleJanitors(deps.sessions, session.projectRoot);
  assertNotBusy(session);
  if (session.turn) throw jsonRpcError(ERROR_CODES.invalid_state, "/rewind refused while a turn is running");
  if (!/^\d+$/.test(args)) throw jsonRpcError(ERROR_CODES.invalid_params, "/rewind needs a checkpoint id: /rewind <checkpointId>");
  const checkpointId = Number(args);
  const ckpt = deps.db
    .query("SELECT run_id, event_id, expired_at FROM checkpoints WHERE id = ?")
    .get(checkpointId) as { run_id: string; event_id: number; expired_at: string | null } | null;
  if (!ckpt) throw jsonRpcError(ERROR_CODES.invalid_params, `unknown checkpoint: ${args}`);
  if (!deps.sessions.runIds(sessionId).includes(ckpt.run_id)) {
    throw jsonRpcError(ERROR_CODES.invalid_params, `checkpoint ${args} is not in session ${sessionId}`);
  }
  if (ckpt.expired_at !== null) throw jsonRpcError(ERROR_CODES.invalid_state, `Rewind blocked: checkpoint ${args} expired`);
  const mode = opts.mode ?? "both";
  if (mode === "conversation") return rewindConversation(deps, sessionId, checkpointId, ckpt, opts.report);
  session.busy = true;
  try {
    return await restoreFilesAndRewind(deps, session, sessionId, checkpointId, ckpt, mode, opts);
  } finally {
    session.busy = false;
  }
}

async function restoreFilesAndRewind(
  deps: SessionDeps,
  session: SessionRecord,
  sessionId: string,
  checkpointId: number,
  ckpt: { run_id: string; event_id: number },
  mode: "both" | "files",
  opts: RewindOptions,
): Promise<string> {
  const before = sessionBranches(deps.db, sessionId).length;
  const journaled = await restoreSessionToCheckpoint(deps.db, sessionId, checkpointId, {
    projectRoot: session.projectRoot,
    stateDir: deps.stateDir,
    registry: sessionRegistry(deps, session),
    ...(mode === "files" ? { filesOnly: true } : {}),
    ...(opts.keepExternal === true ? { keepExternal: true } : {}),
    ...(opts.force !== undefined ? { force: opts.force } : {}),
    ...(opts.humanApprovalId !== undefined ? { humanApprovalId: opts.humanApprovalId } : {}),
  });
  if (journaled !== null) {
    if (!journaled.ok) {
      throw jsonRpcError(ERROR_CODES.invalid_state, `Rewind blocked: ${journaled.reason ?? "unknown reason"}`);
    }
    const count = journaled.restoredPaths?.length ?? 0;
    const lines = [
      mode === "files"
        ? `Restored files to checkpoint ${checkpointId}: ${count} file(s); conversation unchanged.`
        : `Rewound to checkpoint ${checkpointId}: restored ${count} file(s).`,
    ];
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
    if (mode !== "files") {
      dropAuthorityOffPath(deps.db, sessionId, session);
      abandonedPrompt(deps, sessionId, before, opts.report);
    }
    return clean(lines.join("\n"));
  }
  if (mode === "files") throw jsonRpcError(ERROR_CODES.invalid_state, "files-only restore needs a checkpoint taken by store v2");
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
        registry: sessionRegistry(deps, session),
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
          registry: sessionRegistry(deps, session),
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
    registry: sessionRegistry(deps, session),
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
  abandonedPrompt(deps, sessionId, before, opts.report);
  return clean(`Rewound to checkpoint ${checkpointId}: restored ${restored.length} file(s).`);
}
