import { appendEvent } from "../../core/event-log.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";

export type ReviewOutcome = "allow" | "refuse" | "ask";

export interface CachedReview {
  verdict: ReviewOutcome;
  reason: string;
  reviewerModel: string;
}

export function findCachedReview(db: Database, sessionId: string, callHash: string): CachedReview | null {
  try {
    const row = db
      .query(
        "SELECT payload FROM events WHERE kind = 'approval.reviewed' AND json_extract(payload, '$.sessionId') = ? AND json_extract(payload, '$.callHash') = ? AND json_extract(payload, '$.reason') <> 'reviewer-unavailable' ORDER BY id DESC LIMIT 1",
      )
      .get(sessionId, callHash) as { payload: string } | null;
    if (!row) return null;
    const { verdict, reason, reviewerModel } = JSON.parse(row.payload) as Record<string, unknown>;
    if (verdict !== "allow" && verdict !== "refuse" && verdict !== "ask") return null;
    if (typeof reason !== "string" || typeof reviewerModel !== "string") return null;
    return { verdict, reason, reviewerModel };
  } catch {
    return null;
  }
}

/** Refusals since the person last said something: all of them, and those aimed at one target. */
export function countRefusals(db: Database, sessionId: string, personKey: string, targetKey: string): { total: number; sameTarget: number } {
  const row = db
    .query(
      "SELECT COUNT(*) AS total, COALESCE(SUM(json_extract(payload, '$.targetKey') = ?), 0) AS same FROM events WHERE kind = 'approval.reviewed' AND json_extract(payload, '$.sessionId') = ? AND json_extract(payload, '$.personKey') = ? AND json_extract(payload, '$.verdict') = 'refuse'",
    )
    .get(targetKey, sessionId, personKey) as { total: number; same: number };
  return { total: row.total, sameTarget: row.same };
}

export function logReviewed(input: {
  db: Database;
  runId: string;
  askId: string;
  sessionId: string;
  callHash: string;
  category: string;
  verdict: ReviewOutcome;
  reason: string;
  reviewerModel: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  cacheHit: boolean;
  personKey: string;
  targetKey: string;
}): void {
  const { db, runId, costUsd, ...payload } = input;
  appendEvent(db, runId, "approval.reviewed", payload, {
    actor: "kernel",
    tokensIn: input.tokensIn,
    tokensOut: input.tokensOut,
    costUsd,
  });
}
