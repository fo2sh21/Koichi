import { activeBranchSpans, confirmLedgerEntry, ledgerScopeForSession, readLedger, retireLedgerEntry, type LedgerScope } from "../../context/ledger/store.ts";
import type { LedgerEntry } from "../../context/ledger/ledger.ts";
import { actingProgram, countsAsPerson } from "../../core/person.ts";
import { inSpan } from "../../core/session-branches.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { ERROR_CODES } from "../../protocol/errors.ts";
import type { ConnectionContext } from "../connection.ts";
import { jsonRpcError } from "./errors.ts";
import { requireSession, type SessionDeps } from "./turns.ts";
import { staleRuleNote } from "./ledger-staleness.ts";

function requireHumanClient(ctx: Pick<ConnectionContext, "client"> | undefined): void {
  if (ctx?.client && !countsAsPerson(ctx.client)) {
    throw jsonRpcError(ERROR_CODES.forbidden_scope, `only a human client can confirm or retire pinned entries`);
  }
}

function scopeOf(deps: SessionDeps, sessionId: string): LedgerScope {
  requireSession(deps, sessionId);
  return ledgerScopeForSession(deps.db, sessionId);
}

function requireIdleTurn(deps: SessionDeps, sessionId: string): void {
  const session = requireSession(deps, sessionId);
  if (session.turn) throw jsonRpcError(ERROR_CODES.invalid_state, `turn ${session.turn.runId} is running`);
}

function pinnedTurns(db: Database, sessionId: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const span of activeBranchSpans(db, sessionId)) {
    const rows = db
      .query(
        "SELECT seq, payload FROM events WHERE run_id = ? AND kind IN ('constraint.added', 'constraint.proposed') AND actor = 'kernel' ORDER BY id",
      )
      .all(span.runId) as { seq: number; payload: string }[];
    for (const row of rows) {
      if (!inSpan(row.seq, span)) continue;
      try {
        const id = (JSON.parse(row.payload) as { id?: unknown }).id;
        if (typeof id === "string" && !out.has(id)) out.set(id, span.turn);
      } catch {
        continue;
      }
    }
  }
  return out;
}

export function ledgerList(deps: SessionDeps, p: { sessionId: string }) {
  const session = requireSession(deps, p.sessionId);
  const scope = ledgerScopeForSession(deps.db, p.sessionId);
  const turns = pinnedTurns(deps.db, p.sessionId);
  const state = readLedger(deps.db, scope);
  const staleOpts = { projectRoot: session.projectRoot, stateDir: deps.stateDir };
  const entries: Array<LedgerEntry & { turn?: number; proposed?: true; note?: string; stale?: true }> = state.active.map((e) => {
    const turn = turns.get(e.id);
    const note = staleRuleNote(e, state, staleOpts);
    return {
      ...e,
      ...(turn === undefined ? {} : { turn }),
      ...(note === undefined ? {} : { note, stale: true as const }),
    };
  });
  for (const e of state.proposed) {
    const turn = turns.get(e.id);
    entries.push(turn === undefined ? { ...e, proposed: true as const } : { ...e, turn, proposed: true as const });
  }
  return { sessionId: p.sessionId, entries };
}

export function ledgerRemove(deps: SessionDeps, p: { sessionId: string; id: string }, ctx?: Pick<ConnectionContext, "client">) {
  requireHumanClient(ctx);
  requireIdleTurn(deps, p.sessionId);
  const scope = scopeOf(deps, p.sessionId);
  const program = actingProgram(ctx?.client);
  const state = readLedger(deps.db, scope);
  const cur = state.active.find((e) => e.id === p.id);
  if (!cur) {
    const proposal = state.proposed.find((e) => e.id === p.id);
    if (proposal) {
      retireLedgerEntry(deps.db, p.sessionId, scope, p.id, "user", program);
      return { sessionId: p.sessionId, id: p.id };
    }
    throw jsonRpcError(ERROR_CODES.not_found, `no pinned entry ${p.id}`);
  }
  if (cur.source === "instruction_file" && !cur.confirmed) {
    throw jsonRpcError(ERROR_CODES.invalid_params, `${p.id} comes from ${cur.path ?? "a project file"}; edit that file to remove it`);
  }
  retireLedgerEntry(deps.db, p.sessionId, scope, p.id, "user", program);
  return { sessionId: p.sessionId, id: p.id };
}

export function ledgerConfirm(deps: SessionDeps, p: { sessionId: string; id: string }, ctx?: Pick<ConnectionContext, "client">) {
  requireHumanClient(ctx);
  requireIdleTurn(deps, p.sessionId);
  const scope = scopeOf(deps, p.sessionId);
  const program = actingProgram(ctx?.client);
  const done = confirmLedgerEntry(deps.db, p.sessionId, scope, p.id, program);
  if (!done) throw jsonRpcError(ERROR_CODES.not_found, `no pinned entry ${p.id}`);
  return { sessionId: p.sessionId, id: p.id, confirmed: true as const };
}
