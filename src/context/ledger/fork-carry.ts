import { appendEvent } from "../../core/event-log.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { foldLedger, type LedgerEvent } from "./ledger.ts";
import { chainSeqOf, ledgerEvents } from "./store.ts";

export interface ForkPoint {
  runId: string;
  eventId: number;
  seq: number;
}

function sourceRuns(db: Database, sessionId: string): string[] {
  const rows = db.query("SELECT turn_run_id FROM proj_session_runs WHERE run_id = ? ORDER BY turn").all(sessionId) as { turn_run_id: string }[];
  return rows.map((r) => r.turn_run_id);
}

function sourceSeq(payload: string): { source?: unknown; seq?: unknown } {
  try {
    return JSON.parse(payload) as { source?: unknown; seq?: unknown };
  } catch {
    return {};
  }
}

// Entries added after the fork point still carry when they quote a user message from before it (a later note_decision or auto_extract).
export function carryLedgerToFork(db: Database, fromSessionId: string, toSessionId: string, at: ForkPoint): number {
  const forkSeq = chainSeqOf(db, at.runId, at.seq);
  const byId = new Map<number, LedgerEvent>();
  for (const runId of [at.runId, ...sourceRuns(db, fromSessionId)]) {
    for (const e of ledgerEvents(db, { sessionId: fromSessionId, runId })) byId.set(e.id, e);
  }
  const kept = [...byId.values()].filter((e) => {
    if (e.id < at.eventId) return true;
    if (e.kind !== "constraint.added") return false;
    const p = sourceSeq(e.payload);
    return (p.source === "user_message" || p.source === "note_decision" || p.source === "auto_extract") && typeof p.seq === "number" && p.seq <= forkSeq;
  });
  const state = foldLedger(kept);
  for (const entry of state.active) appendEvent(db, toSessionId, "constraint.added", entry, { actor: "kernel" });
  for (const entry of state.proposed) appendEvent(db, toSessionId, "constraint.proposed", entry, { actor: "kernel" });
  for (const entry of state.active) {
    if (entry.confirmed === true) appendEvent(db, toSessionId, "constraint.confirmed", { id: entry.id, by: "user" }, { actor: "kernel" });
  }
  const live = new Set([...state.active, ...state.proposed].map((e) => e.id));
  // The fork's turns still read the source runs up to the cut, so an entry retired on the source session must be retired again here.
  for (const id of state.everAdded) if (!live.has(id)) appendEvent(db, toSessionId, "constraint.retired", { id, by: "user" }, { actor: "kernel" });
  return state.active.length;
}
