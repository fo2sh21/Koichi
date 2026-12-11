import { appendEvent } from "../../core/event-log.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import { breakPointCap, findBoundary, type TodoSnapshot } from "../../context/break-points.ts";
import { resolveGovernor } from "../../context/governor.ts";
import type { RunContext } from "./run-context.ts";

function parseObject(payload: string): Record<string, unknown> {
  try {
    const v = JSON.parse(payload) as unknown;
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function levelOf(payload: string): number | null {
  const level = parseObject(payload)["level"];
  return level === 1 || level === 2 || level === 3 ? level : null;
}

function todoSnapshots(payload: string): TodoSnapshot[] | null {
  const args = parseObject(payload)["args"];
  if (typeof args !== "object" || args === null || !Array.isArray((args as { items?: unknown }).items)) return null;
  const out: TodoSnapshot[] = [];
  for (const item of (args as { items: unknown[] }).items) {
    if (typeof item !== "object" || item === null) continue;
    const content = (item as { content?: unknown }).content;
    const status = (item as { status?: unknown }).status;
    if (typeof content === "string" && typeof status === "string") out.push({ content, status });
  }
  return out;
}

function lastTodoBefore(db: Database, runId: string, seq: number): TodoSnapshot[] | undefined {
  const rows = db
    .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'tool.proposed' AND seq <= ? ORDER BY seq DESC")
    .all(runId, seq) as { payload: string }[];
  for (const row of rows) {
    if (parseObject(row.payload)["tool"] !== "todo") continue;
    return todoSnapshots(row.payload) ?? undefined;
  }
  return undefined;
}

export function shouldDeferCompaction(rc: RunContext, tokens: number): boolean {
  const cfg = resolveGovernor(rc.opts.profile?.governor);
  const cap = breakPointCap(cfg);
  if (cap === undefined || cfg.soonTokens === undefined) return false;
  const status = rc.db
    .query("SELECT seq, kind, payload FROM events WHERE run_id = ? AND kind IN ('governor.level', 'governor.compacted', 'governor.deferred') ORDER BY seq ASC")
    .all(rc.runId) as { seq: number; kind: string; payload: string }[];
  let lastCompacted = -1;
  for (const row of status) if (row.kind === "governor.compacted") lastCompacted = row.seq;
  let stretchStart: number | null = null;
  let alreadyDeferred = false;
  for (const row of status) {
    if (row.seq <= lastCompacted) continue;
    if (row.kind === "governor.deferred") alreadyDeferred = true;
    else if (row.kind === "governor.level" && stretchStart === null && levelOf(row.payload) === 2) stretchStart = row.seq;
  }
  if (stretchStart === null) return false;
  const request = rc.db
    .query("SELECT seq FROM events WHERE run_id = ? AND kind = 'model.request' AND seq < ? AND seq > ? ORDER BY seq DESC LIMIT 1")
    .get(rc.runId, stretchStart, lastCompacted) as { seq: number } | null;
  const windowStart = request !== null ? request.seq : stretchStart;
  const rows = rc.db
    .query(
      "SELECT seq, kind, payload FROM events WHERE run_id = ? AND seq >= ? AND kind IN ('checkpoint.created', 'model.turn', 'verifier.passed', 'tool.proposed', 'tool.result') ORDER BY seq ASC",
    )
    .all(rc.runId, windowStart) as { seq: number; kind: string; payload: string }[];
  const boundary = findBoundary(rows, lastTodoBefore(rc.db, rc.runId, windowStart - 1));
  if (boundary === null && tokens < cap) {
    if (!alreadyDeferred) {
      appendEvent(rc.db, rc.runId, "governor.deferred", { tokens, soonTokens: cfg.soonTokens, capTokens: cap }, { actor: "kernel" });
    }
    return true;
  }
  if (!alreadyDeferred) return false;
  if (boundary !== null) {
    appendEvent(rc.db, rc.runId, "governor.break_point", { tokens, boundary: boundary.kind, boundarySeq: boundary.seq }, { actor: "kernel" });
  } else {
    appendEvent(rc.db, rc.runId, "governor.break_point", { tokens, boundary: "cap" }, { actor: "kernel" });
  }
  return false;
}
