import type { SqlDb as Database } from "../core/sqlite.ts";
import { encodeTranscriptItem, type TranscriptItem } from "../core/transcript.ts";

// Deliberately low so the estimate errs high: undercounting is the unsafe side for the level-3 trigger.
export const BYTES_PER_TOKEN = 3;

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / BYTES_PER_TOKEN);
}

export const IMAGE_ATTACHMENT_TOKENS = 1_000;

export function estimateItemTokens(item: TranscriptItem): number {
  if (item.kind === "attachment") {
    if (item.media === "image") return IMAGE_ATTACHMENT_TOKENS;
    return estimateTokens(encodeTranscriptItem(item)) + Math.ceil(item.bytes / BYTES_PER_TOKEN);
  }
  return estimateTokens(encodeTranscriptItem(item));
}

export function measureContext(m: {
  prefixBytes: string;
  items: readonly TranscriptItem[];
  baseline?: { usage: Usage; itemsAfter: number };
}): { tokens: number; source: "usage" | "estimate" } {
  const sum = (items: readonly TranscriptItem[]) => items.reduce((n, i) => n + estimateItemTokens(i), 0);
  if (!m.baseline) return { tokens: estimateTokens(m.prefixBytes) + sum(m.items), source: "estimate" };
  const { usage, itemsAfter } = m.baseline;
  if (!Number.isInteger(itemsAfter) || itemsAfter < 0 || itemsAfter > m.items.length) {
    throw new Error(`itemsAfter out of range: ${itemsAfter}`);
  }
  const tail = itemsAfter === 0 ? [] : m.items.slice(-itemsAfter);
  return { tokens: usage.inputTokens + usage.outputTokens + sum(tail), source: "usage" };
}

/** For resume only: a running engine keeps the baseline in memory instead of reading the log every turn. */
export function usageBaseline(db: Database, runId: string): { usage: Usage; afterSeq: number } | null {
  const responses = db
    .query("SELECT seq, payload FROM events WHERE run_id = ? AND kind = 'model.response' ORDER BY seq DESC")
    .all(runId) as { seq: number; payload: string }[];
  for (const r of responses) {
    const payload = JSON.parse(r.payload) as { usage?: Usage; promptTokens?: unknown; baselineOutputTokens?: unknown; purpose?: string };
    if (payload.purpose !== undefined) continue;
    const usage = payload.usage;
    if (!usage) continue;
    const rewrite = db.query("SELECT 1 AS one FROM events WHERE run_id = ? AND kind = 'transcript.rewrite' AND seq > ? LIMIT 1").get(runId, r.seq);
    if (rewrite) return null;
    const append = db
      .query("SELECT seq FROM events WHERE run_id = ? AND kind = 'transcript.append' AND seq > ? ORDER BY seq LIMIT 1")
      .get(runId, r.seq) as { seq: number } | null;
    if (!append) return null;
    const inputTokens =
      typeof payload.promptTokens === "number" && Number.isFinite(payload.promptTokens) ? payload.promptTokens : usage.inputTokens;
    const outputTokens =
      typeof payload.baselineOutputTokens === "number" && Number.isFinite(payload.baselineOutputTokens) ? payload.baselineOutputTokens : usage.outputTokens;
    return { usage: { inputTokens, outputTokens }, afterSeq: append.seq };
  }
  return null;
}
