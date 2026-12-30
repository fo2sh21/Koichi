import { carryLedgerToFork } from "../../context/ledger/fork-carry.ts";
import { appendEvent } from "../../core/event-log.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import type { ConnectionContext } from "../connection.ts";
import { jsonRpcError } from "./errors.ts";
import { carryGraphSwitch } from "./graph-switch.ts";
import { waitProjectSettleJanitors } from "./hook-turns.ts";
import { requireApproveScope, toSession } from "./methods.ts";
import { runRewind, type RewindReport } from "./rewind-command.ts";
import { assertNotBusy, requireSession, type SessionDeps } from "./turns.ts";

export interface ForkParams {
  sessionId: string;
  checkpointId: string;
  mode?: "both" | "conversation";
}

function carriedTokens(deps: SessionDeps, runIds: readonly string[], eventId: number): number {
  const marks = runIds.map(() => "?").join(",");
  const row = deps.db
    .query(`SELECT tokens_in FROM events WHERE run_id IN (${marks}) AND id < ? AND tokens_in IS NOT NULL ORDER BY id DESC LIMIT 1`)
    .get(...runIds, eventId) as { tokens_in: number } | null;
  return row?.tokens_in ?? 0;
}

export async function forkSession(deps: SessionDeps, ctx: ConnectionContext, p: ForkParams): Promise<Record<string, unknown>> {
  const src = requireSession(deps, p.sessionId);
  if (src.mode === "auto") requireApproveScope(ctx);
  assertNotBusy(src);
  if (src.turn) throw jsonRpcError(ERROR_CODES.invalid_state, "fork refused while a turn is running");
  if (!/^\d+$/.test(p.checkpointId)) throw jsonRpcError(ERROR_CODES.invalid_params, `unknown checkpoint: ${p.checkpointId}`);
  const checkpointId = Number(p.checkpointId);
  const ckpt = deps.db
    .query("SELECT c.run_id, c.event_id, e.seq FROM checkpoints c JOIN events e ON e.id = c.event_id WHERE c.id = ?")
    .get(checkpointId) as { run_id: string; event_id: number; seq: number } | null;
  const runIds = deps.sessions.runIds(p.sessionId);
  if (!ckpt || !runIds.includes(ckpt.run_id)) {
    throw jsonRpcError(ERROR_CODES.invalid_params, `checkpoint ${p.checkpointId} is not in session ${p.sessionId}`);
  }
  const report: RewindReport = {};
  if ((p.mode ?? "both") === "both") {
    await waitProjectSettleJanitors(deps.sessions, src.projectRoot);
    await runRewind(deps, p.sessionId, p.checkpointId, { mode: "files", report });
  }
  const rec = deps.sessions.create({
    projectRoot: src.projectRoot,
    mode: src.mode,
    title: `${src.title ?? "Session"} (fork)`.slice(0, 256),
    ...(src.attended === false ? { attended: false } : {}),
    ...(src.model !== undefined ? { model: src.model } : {}),
    ...(src.effort !== undefined ? { effort: src.effort } : {}),
  });
  appendEvent(
    deps.db,
    rec.sessionId,
    "session.forked",
    { fromSessionId: p.sessionId, checkpointId, runId: ckpt.run_id, cutSeq: ckpt.seq },
    { actor: "kernel" },
  );
  carryGraphSwitch(deps.db, p.sessionId, rec.sessionId);
  carryLedgerToFork(deps.db, p.sessionId, rec.sessionId, { runId: ckpt.run_id, eventId: ckpt.event_id, seq: ckpt.seq });
  return {
    session: toSession(rec),
    carriedTokens: carriedTokens(deps, runIds, ckpt.event_id),
    ...(report.flags !== undefined && report.flags.length > 0 ? { flags: report.flags } : {}),
    ...(report.honesty !== undefined && (report.flags ?? []).length > 0 ? { honesty: report.honesty } : {}),
  };
}
