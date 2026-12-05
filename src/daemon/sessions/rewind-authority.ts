import type { SqlDb as Database } from "../../core/sqlite.ts";
import { sessionBranches, type BranchSpan } from "../../core/session-branches.ts";
import type { SessionRecord } from "./store.ts";

type Authority = Partial<Pick<SessionRecord, "sessionAllows" | "sessionGrants" | "grantAsks" | "envelopeRun">>;

function onPath(spans: readonly BranchSpan[], runId: string, seq: number): boolean {
  return spans.some(
    (s) => s.runId === runId && (s.afterSeq === undefined || seq > s.afterSeq) && (s.untilSeq === undefined || seq <= s.untilSeq),
  );
}

function answeredAt(db: Database, askId: string, runs: ReadonlySet<string>): { run_id: string; seq: number } | null {
  const rows = db
    .query("SELECT run_id, seq FROM events WHERE kind = 'approval.answered' AND json_extract(payload, '$.askId') = ? ORDER BY id DESC")
    .all(askId) as { run_id: string; seq: number }[];
  return rows.find((r) => runs.has(r.run_id)) ?? null;
}

export function dropAuthorityOffPath(db: Database, sessionId: string, session: Authority): void {
  const branches = sessionBranches(db, sessionId);
  const spans = branches[0]?.spans ?? [];
  const runs = new Set(branches.flatMap((b) => b.spans.map((s) => s.runId)));
  const kept = (askId: string | undefined): boolean => {
    if (askId === undefined) return false;
    const at = answeredAt(db, askId, runs);
    return at !== null && onPath(spans, at.run_id, at.seq);
  };
  if (session.sessionAllows) {
    for (const [key, allow] of [...session.sessionAllows]) if (!kept(allow.askId)) session.sessionAllows.delete(key);
  }
  if (session.sessionGrants) {
    const asks = session.grantAsks;
    const keep = session.sessionGrants.filter((g) => kept(asks?.get(g)));
    session.sessionGrants.splice(0, session.sessionGrants.length, ...keep);
  }
  if (session.envelopeRun !== undefined) {
    const row = db
      .query("SELECT seq FROM events WHERE run_id = ? AND kind = 'plan.amendment_approved' ORDER BY seq DESC LIMIT 1")
      .get(session.envelopeRun) as { seq: number } | null;
    if (!row || !onPath(spans, session.envelopeRun, row.seq)) delete session.envelopeRun;
  }
}
