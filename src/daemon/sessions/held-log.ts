import type { SqlDb as Database } from "../../core/sqlite.ts";
import { parseOutsideItemRef } from "../../graph/engine/outside-open-ask.ts";
import { isEffectClass, isHumanOnlyAsk, reachesOutsideRoot } from "./provenance.ts";

export interface HeldCall {
  id: number;
  runId: string;
  proposalId: number;
  tool: string;
  argHash: string;
  reason: string;
  askKind: "tool" | "amendment";
  humanOnly: boolean;
  irreversible: boolean;
  recheck: boolean;
  payload: Record<string, unknown>;
  answer?: { decision: "yes" | "no"; reason?: string; clientId: string | null; program?: string; seq: number };
  /** The run that carried out a yes. */
  startedIn?: string;
  startedSeq?: number;
  /** The same call was held again later, so only the later one can be answered. */
  superseded: boolean;
}

export function wireHeldId(id: number): string {
  return `h${id}`;
}

function parse(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const text = (v: unknown): string => (typeof v === "string" ? v : "");

export function heldNeedsHuman(p: Record<string, unknown>): boolean {
  const effectClass = typeof p["effectClass"] === "string" ? p["effectClass"] : undefined;
  const knownClass = isEffectClass(effectClass) ? effectClass : undefined;
  const amendment = p["askKind"] === "amendment";
  return (
    p["irreversible"] === true ||
    isHumanOnlyAsk(
      {
        askId: "",
        argHash: "",
        proposalEventId: -1,
        kind: amendment ? "amendment" : "tool",
        ...(typeof p["askScope"] === "string" ? { askScope: p["askScope"] } : {}),
        tool: text(p["tool"]),
        outsideRoot: reachesOutsideRoot(p),
        ...(typeof p["mcpDefHash"] === "string" && p["mcpDefHash"].length > 0 ? { mcpDefHash: p["mcpDefHash"] } : {}),
        ...(knownClass !== undefined ? { effectiveEffectClass: knownClass } : amendment ? { effectClassMissing: true as const } : {}),
      },
      undefined,
      { ...(knownClass !== undefined ? { effectClass: knownClass } : {}) },
    )
  );
}

// A rewind drops the rest of its turn and every later turn, and the calls held there go with them.
const HELD_SQL = `
  SELECT e.id, e.run_id, e.payload FROM events e
  JOIN proj_session_runs r ON r.turn_run_id = e.run_id AND r.run_id = ?1
  WHERE e.kind = 'action.held' AND json_extract(e.payload, '$.repeatOf') IS NULL
    AND e.id > COALESCE((SELECT MAX(id) FROM events WHERE run_id = ?1 AND kind = 'held.cleared'), 0)
    AND NOT EXISTS (
      SELECT 1 FROM events w
      LEFT JOIN proj_session_runs cut ON cut.turn_run_id = json_extract(w.payload, '$.runId') AND cut.run_id = ?1
      WHERE w.run_id = ?1 AND w.kind = 'session.rewound' AND w.id > e.id
        AND ((e.run_id = json_extract(w.payload, '$.runId') AND e.seq >= json_extract(w.payload, '$.cutSeq')) OR r.turn > cut.turn)
    )
  ORDER BY e.id`;

/** Every call held in the session, oldest first, read from the log alone so any daemon process sees the same list. */
export function readHeld(db: Database, sessionId: string): HeldCall[] {
  const calls = new Map<number, HeldCall>();
  const latest = new Map<string, HeldCall>();
  for (const row of db.query(HELD_SQL).all(sessionId) as { id: number; run_id: string; payload: string }[]) {
    const p = parse(row.payload);
    const call: HeldCall = {
      id: row.id,
      runId: row.run_id,
      proposalId: typeof p["proposalId"] === "number" ? p["proposalId"] : -1,
      tool: text(p["tool"]),
      argHash: text(p["argHash"]),
      reason: text(p["reviewReason"]) || text(p["reason"]),
      askKind: p["askKind"] === "amendment" ? "amendment" : "tool",
      humanOnly: heldNeedsHuman(p),
      irreversible: p["irreversible"] === true,
      recheck: p["recheck"] === true,
      payload: p,
      superseded: false,
    };
    const before = latest.get(call.argHash);
    if (before) before.superseded = true;
    latest.set(call.argHash, call);
    calls.set(call.id, call);
  }
  if (calls.size === 0) return [];
  const marks = db
    .query("SELECT seq, kind, payload FROM events WHERE run_id = ? AND kind IN ('held.answered', 'held.started') ORDER BY seq")
    .all(sessionId) as { seq: number; kind: string; payload: string }[];
  for (const row of marks) {
    const p = parse(row.payload);
    const call = calls.get(Number(p["heldId"]));
    if (!call) continue;
    if (row.kind === "held.started") {
      call.startedIn = text(p["runId"]);
      call.startedSeq = row.seq;
      continue;
    }
    const by = p["provenance"] as { clientId?: unknown; program?: unknown } | undefined;
    call.answer = {
      decision: p["decision"] === "yes" ? "yes" : "no",
      ...(typeof p["reason"] === "string" ? { reason: p["reason"] } : {}),
      clientId: typeof by?.clientId === "string" ? by.clientId : null,
      ...(typeof by?.program === "string" && by.program.length > 0 ? { program: by.program } : {}),
      seq: row.seq,
    };
  }
  return [...calls.values()];
}

export function isHeldHookQuestion(call: HeldCall): boolean {
  const raw = call.payload["outsideItem"];
  const kind = typeof raw === "object" && raw !== null ? (raw as { kind?: unknown }).kind : undefined;
  if (kind === "hook" || kind === "language-server") return true;
  const parsed = parseOutsideItemRef(raw)?.kind;
  return parsed === "hook" || parsed === "language-server";
}

export function stillOpen(call: HeldCall): boolean {
  if (call.answer) return !isHeldHookQuestion(call) && call.answer.decision === "yes" && call.startedIn === undefined;
  return !call.superseded;
}
