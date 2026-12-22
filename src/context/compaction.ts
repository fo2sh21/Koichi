import type { GistRecord } from "./gist-check.ts";
import { liveRows, maskTranscript, type LiveRow, type MaskOptions } from "./mask.ts";
import { measureContext } from "./measure.ts";
import type { SqlDb as Database } from "../core/sqlite.ts";
import { rewriteTranscript, type TranscriptItem, type TranscriptRef } from "../core/transcript.ts";

export interface SummarySpan {
  seqFrom: number;
  seqTo: number;
}

export type Summarizer = (items: readonly TranscriptItem[], previous?: string, span?: SummarySpan) => Promise<string | { text: string; gist?: GistRecord }>;

export interface CompactionDeps {
  prefixBytes: string;
  target: number;
  initialTokens?: number;
  maxTokens?: number;
  mask: MaskOptions;
  summarize: Summarizer;
  keepTail?: number;
  label?: (text: string, seqFrom: number, seqTo: number) => string;
  strategies?: readonly ("stash" | "stale_reads" | "clean_failures" | "mask" | "summarize")[];
  stash?: () => number | undefined;
  staleReads?: () => number | undefined;
  cleanFailures?: () => number | undefined;
  /** Called with the steps and token count committed so far after each rewrite. */
  onStep?: (steps: readonly CompactionStep[], tokens: number) => void;
}

export interface CompactionStep {
  strategy: "stash" | "stale_reads" | "clean_failures" | "mask" | "summarize";
  tokensBefore: number;
  tokensAfter: number;
  seq?: number;
}

export interface CompactionResult {
  steps: CompactionStep[];
  tokens: number;
  underTarget: boolean;
}

const STRATEGIES = ["stash", "stale_reads", "clean_failures", "mask", "summarize"] as const;

export function measureLive(db: Database, runId: string, prefixBytes: string): number {
  return measureContext({ prefixBytes, items: liveRows(db, runId).map((r) => r.item) }).tokens;
}

export function previousSummary(rows: readonly LiveRow[]): string | undefined {
  let out: string | undefined;
  for (const r of rows) {
    if (r.item.kind === "summary") out = r.item.text;
  }
  return out;
}

const isUserItem = (kind: TranscriptItem["kind"]): boolean => kind === "user_text" || kind === "attachment";

function headEnd(rows: readonly LiveRow[]): number {
  let end = rows.findIndex((r) => isUserItem(r.item.kind));
  if (end < 0) return -1;
  while (end + 1 < rows.length && rows[end + 1]!.item.kind === "attachment") end += 1;
  return end;
}

export function planSummaryRewrite(
  rows: readonly LiveRow[],
  keepTail: number,
): { supersedes: TranscriptRef[]; summarized: LiveRow[]; kept: LiveRow[]; seqFrom: number; seqTo: number } | null {
  const firstIdx = headEnd(rows);
  if (firstIdx < 0) return null;
  const after = rows.slice(firstIdx + 1);
  if (after.length === 0) return null;
  let kept: LiveRow[] = [];
  if (keepTail > 0) {
    let start = rows.length - keepTail;
    if (start > firstIdx) {
      while (start > firstIdx + 1) {
        const kind = rows[start]!.item.kind;
        if (kind === "assistant" || isUserItem(kind)) break;
        start -= 1;
      }
      const kind = rows[start]!.item.kind;
      if (start > firstIdx && (kind === "assistant" || isUserItem(kind))) {
        kept = rows.slice(start);
      }
    }
  }
  const summarized = after.slice(0, after.length - kept.length);
  if (!summarized.some((r) => r.item.kind !== "summary")) return null;
  const supersedes = after.map((r) => ({ seq: r.seq, idx: r.idx }));
  let seqFrom = summarized[0]!.seq;
  let seqTo = summarized[0]!.seq;
  for (const r of summarized) {
    if (r.seq < seqFrom) seqFrom = r.seq;
    if (r.seq > seqTo) seqTo = r.seq;
  }
  return { supersedes, summarized, kept, seqFrom, seqTo };
}

export async function compact(db: Database, runId: string, deps: CompactionDeps): Promise<CompactionResult> {
  const keepTail = deps.keepTail ?? 0;
  const steps: CompactionStep[] = [];
  let tokens = Math.max(measureLive(db, runId, deps.prefixBytes), deps.initialTokens ?? 0);
  if (tokens <= deps.target) return { steps, tokens, underTarget: true };
  const committed = (): void => { deps.onStep?.([...steps], tokens); };
  for (const strategy of deps.strategies ?? STRATEGIES) {
    if (tokens <= deps.target) break;
    if (strategy === "stash") {
      if (!deps.stash) continue;
      const beforeLive = measureLive(db, runId, deps.prefixBytes);
      const seq = deps.stash();
      if (seq !== undefined) {
        const afterLive = measureLive(db, runId, deps.prefixBytes);
        const after = Math.max(afterLive, tokens - Math.max(0, beforeLive - afterLive));
        steps.push({ strategy: "stash", tokensBefore: tokens, tokensAfter: after, seq });
        tokens = after;
        committed();
      }
    } else if (strategy === "stale_reads") {
      if (!deps.staleReads) continue;
      const beforeLive = measureLive(db, runId, deps.prefixBytes);
      const seq = deps.staleReads();
      if (seq !== undefined) {
        const afterLive = measureLive(db, runId, deps.prefixBytes);
        const after = Math.max(afterLive, tokens - Math.max(0, beforeLive - afterLive));
        steps.push({ strategy: "stale_reads", tokensBefore: tokens, tokensAfter: after, seq });
        tokens = after;
        committed();
      }
    } else if (strategy === "clean_failures") {
      if (!deps.cleanFailures) continue;
      const beforeLive = measureLive(db, runId, deps.prefixBytes);
      const seq = deps.cleanFailures();
      if (seq !== undefined) {
        const afterLive = measureLive(db, runId, deps.prefixBytes);
        const after = Math.max(afterLive, tokens - Math.max(0, beforeLive - afterLive));
        steps.push({ strategy: "clean_failures", tokensBefore: tokens, tokensAfter: after, seq });
        tokens = after;
        committed();
      }
    } else if (strategy === "mask") {
      const beforeMaskLive = measureLive(db, runId, deps.prefixBytes);
      const masked = maskTranscript(db, runId, deps.mask);
      if (masked) {
        const afterLive = measureLive(db, runId, deps.prefixBytes);
        const after = Math.max(afterLive, tokens - Math.max(0, beforeMaskLive - afterLive));
        steps.push({ strategy: "mask", tokensBefore: tokens, tokensAfter: after, seq: masked.event.seq });
        tokens = after;
        committed();
      }
    } else {
      const applySummarize = async (tail: number): Promise<boolean> => {
        const rows = liveRows(db, runId);
        const head = rows.slice(rows.findIndex((r) => isUserItem(r.item.kind)), headEnd(rows) + 1);
        let plan = planSummaryRewrite(rows, tail);
        if (
          plan &&
          tail > 0 &&
          deps.maxTokens !== undefined &&
          measureContext({
            prefixBytes: deps.prefixBytes,
            items: [...head.map((r) => r.item), ...plan.kept.map((r) => r.item)],
          }).tokens >= deps.maxTokens
        ) {
          plan = null;
        }
        if (!plan && tail > 0) plan = planSummaryRewrite(rows, 0);
        if (!plan) return false;
        const items = [...head.map((r) => r.item), ...plan.summarized.map((r) => r.item)];
        const out = await deps.summarize(items, previousSummary(rows), { seqFrom: plan.seqFrom, seqTo: plan.seqTo });
        const text = typeof out === "string" ? out : out.text;
        const gist = typeof out === "string" ? undefined : out.gist;
        const { event } = rewriteTranscript(db, runId, {
          kind: "compaction",
          reason: `summarized events ${plan.seqFrom}–${plan.seqTo}`,
          supersedes: plan.supersedes,
          entries: [
            { source: "harness", item: { kind: "summary", text: deps.label ? deps.label(text, plan.seqFrom, plan.seqTo) : text } },
            ...plan.kept.map((r) => ({ source: r.source, item: r.item })),
          ],
        });
        const after = measureLive(db, runId, deps.prefixBytes);
        steps.push({ strategy: "summarize", tokensBefore: tokens, tokensAfter: after, seq: event.seq, ...(gist ? { gist } : {}) });
        tokens = after;
        committed();
        return plan.kept.length > 0;
      };
      const keptAny = await applySummarize(keepTail);
      if (keptAny && deps.maxTokens !== undefined && tokens >= deps.maxTokens) {
        await applySummarize(0);
      }
    }
  }
  return { steps, tokens, underTarget: tokens <= deps.target };
}
