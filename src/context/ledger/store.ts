import { appendEvent, withEventTransaction } from "../../core/event-log.ts";
import { sessionBranches, type BranchSpan } from "../../core/session-branches.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { chainHops } from "../fold/hops.ts";
import { foldLedger, nextLedgerId, type LedgerEntry, type LedgerEvent, type LedgerState } from "./ledger.ts";

export function sessionOfRun(db: Database, runId: string): string | null {
  const row = db.query("SELECT run_id FROM proj_session_runs WHERE turn_run_id = ?").get(runId) as { run_id: string } | null;
  return row?.run_id ?? null;
}

export function activeBranchSpans(db: Database, sessionId: string): readonly BranchSpan[] {
  return sessionBranches(db, sessionId)[0]?.spans ?? [];
}

export function activeTurnSpan(db: Database, sessionId: string): BranchSpan | null {
  const spans = activeBranchSpans(db, sessionId);
  return spans.length === 0 ? null : spans[spans.length - 1]!;
}

export function latestTurnRun(db: Database, sessionId: string): string | null {
  return activeTurnSpan(db, sessionId)?.runId ?? null;
}

const SELECT = "SELECT id, kind, actor, payload FROM events WHERE run_id = ? AND seq < ? AND kind IN ('constraint.added', 'constraint.retired', 'constraint.confirmed', 'constraint.proposed')";

export interface LedgerScope {
  runId?: string | null;
  sessionId?: string | null;
  untilSeq?: number;
}

export function ledgerScopeForSession(db: Database, sessionId: string): LedgerScope {
  const head = activeTurnSpan(db, sessionId);
  return {
    sessionId,
    runId: head?.runId ?? null,
    ...(head?.untilSeq === undefined ? {} : { untilSeq: head.untilSeq }),
  };
}

export function ledgerEvents(db: Database, scope: LedgerScope): LedgerEvent[] {
  const out: LedgerEvent[] = [];
  const sessionId = scope.sessionId ?? (scope.runId ? sessionOfRun(db, scope.runId) : null);
  if (sessionId) out.push(...(db.query(SELECT).all(sessionId, Number.MAX_SAFE_INTEGER) as LedgerEvent[]));
  if (scope.runId) {
    for (const hop of chainHops(db, scope.runId)) {
      if (hop.runId === sessionId) continue;
      const until = hop.runId === scope.runId && scope.untilSeq !== undefined ? Math.min(hop.until, scope.untilSeq) : hop.until;
      out.push(...(db.query(SELECT).all(hop.runId, until) as LedgerEvent[]));
    }
  }
  return out;
}

export function readLedger(db: Database, scope: LedgerScope): LedgerState {
  return foldLedger(ledgerEvents(db, scope));
}

export function chainSeqOf(db: Database, runId: string, seq: number): number {
  const hops = chainHops(db, runId);
  return hops[hops.length - 1]!.base + seq;
}

export type NewEntry = Omit<LedgerEntry, "id">;

export function addLedgerEntry(db: Database, writeRunId: string, scope: LedgerScope, entry: NewEntry): { entry: LedgerEntry; added: boolean } {
  return withEventTransaction(db, () => {
    const state = readLedger(db, scope);
    const same = state.active.find((e) => e.kind === entry.kind && e.text === entry.text && e.source === entry.source && e.path === entry.path);
    if (same) return { entry: same, added: false };
    const full: LedgerEntry = { id: nextLedgerId(state), ...entry };
    appendEvent(db, writeRunId, "constraint.added", full, { actor: "kernel" });
    return { entry: full, added: true };
  });
}

export function proposeLedgerEntry(
  db: Database,
  writeRunId: string,
  scope: LedgerScope,
  entry: Omit<NewEntry, "source" | "confirmed">,
  source: "tool_output" | "instruction_file" = "tool_output",
): LedgerEntry | null {
  return withEventTransaction(db, () => {
    const state = readLedger(db, scope);
    if (state.everProposed.has(entry.text) || state.active.some((e) => e.text === entry.text)) return null;
    const full: LedgerEntry = { id: nextLedgerId(state), ...entry, source };
    appendEvent(db, writeRunId, "constraint.proposed", full, { actor: "kernel" });
    return full;
  });
}

export function retireLedgerEntry(
  db: Database,
  writeRunId: string,
  scope: LedgerScope,
  id: string,
  by: "user" | "instruction_file",
  program?: string,
): LedgerEntry | null {
  const state = readLedger(db, scope);
  const cur = state.active.find((e) => e.id === id) ?? (by === "user" ? state.proposed.find((e) => e.id === id) : undefined);
  if (!cur) return null;
  if (by === "instruction_file" && (cur.source !== "instruction_file" || cur.confirmed)) return null;
  appendEvent(
    db,
    writeRunId,
    "constraint.retired",
    { id, by, ...(program !== undefined ? { program } : {}) },
    { actor: "kernel" },
  );
  return cur;
}

export function confirmLedgerEntry(
  db: Database,
  writeRunId: string,
  scope: LedgerScope,
  id: string,
  program?: string,
): LedgerEntry | null {
  const state = readLedger(db, scope);
  const cur = state.active.find((e) => e.id === id) ?? state.proposed.find((e) => e.id === id);
  if (!cur) return null;
  if (cur.confirmed === true) return cur;
  appendEvent(
    db,
    writeRunId,
    "constraint.confirmed",
    { id, by: "user", ...(program !== undefined ? { program } : {}) },
    { actor: "kernel" },
  );
  return { ...cur, confirmed: true };
}
