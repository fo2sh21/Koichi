import type { SqlDb as Database } from "../../core/sqlite.ts";

const MAX_HOPS = 32;

export interface ChainHop {
  runId: string;
  until: number;
  base: number;
}

function handoverFrom(db: Database, runId: string, until: number): { fromRunId: string; cut?: number } | null {
  const row = db
    .query("SELECT payload FROM events WHERE run_id = ? AND kind = 'session.handover' AND actor = 'kernel' AND seq < ? ORDER BY seq LIMIT 1")
    .get(runId, until) as { payload: string } | null;
  if (row === null) return null;
  try {
    const p = JSON.parse(row.payload) as { fromRunId?: unknown; cut?: { seq?: unknown } };
    if (typeof p.fromRunId !== "string") return null;
    return typeof p.cut?.seq === "number" ? { fromRunId: p.fromRunId, cut: p.cut.seq } : { fromRunId: p.fromRunId };
  } catch {
    return null;
  }
}

// A fork's source run also holds the recorded continuation past the cut, so events at or after the cut must never be read.
// Seqs continue across runs (each run's seq is offset past the previous run's last seq) so a #seq names one event.
export function chainHops(db: Database, runId: string): ChainHop[] {
  const hops: { runId: string; until: number }[] = [];
  let cur: { runId: string; until: number } | null = { runId, until: Number.MAX_SAFE_INTEGER };
  while (cur !== null && hops.length < MAX_HOPS) {
    hops.push(cur);
    const h = handoverFrom(db, cur.runId, cur.until);
    cur = h === null ? null : { runId: h.fromRunId, until: h.cut ?? Number.MAX_SAFE_INTEGER };
  }
  const out: ChainHop[] = [];
  let base = 0;
  for (const hop of hops.reverse()) {
    out.push({ ...hop, base });
    const row = db.query("SELECT MAX(seq) AS m FROM events WHERE run_id = ? AND seq < ?").get(hop.runId, hop.until) as { m: number | null };
    if (row.m !== null) base = base + row.m + 1;
  }
  return out;
}
