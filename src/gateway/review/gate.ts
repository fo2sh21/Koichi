import { appendEvent } from "../../core/event-log.ts";
import { assembleResponse } from "../../providers/assemble.ts";
import type { SqlDb as Database } from "../../core/sqlite.ts";
import type { Provider } from "../../providers/types.ts";
import type { TodoItem } from "../../tools/todo.ts";
import type { Verdict } from "../chain-types.ts";
import { buildReviewInput, callHashFor, latestPersonTextId, personMessages } from "./input.ts";
import { REVIEW_SYSTEM, parseReviewerText } from "./prompt.ts";
import { reviewerMayAnswer } from "./scope.ts";

export interface ReviewerConfig {
  model?: string;
  timeoutMs?: number;
  maxInputChars?: number;
}

export const REVIEWER_TIMEOUT_DEFAULT = 20000;
export const REVIEWER_TIMEOUT_MIN = 5000;
export const REVIEWER_TIMEOUT_MAX = 60000;
export const REVIEWER_MAX_INPUT_DEFAULT = 8000;
export const REVIEWER_MAX_INPUT_MIN = 2000;
export const REVIEWER_MAX_INPUT_MAX = 32000;

export function resolveReviewerConfig(raw: unknown): ReviewerConfig {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("reviewer must be an object");
  }
  const rec = raw as Record<string, unknown>;
  const out: ReviewerConfig = {};
  if (rec.model !== undefined) {
    if (typeof rec.model !== "string" || rec.model.length === 0) throw new Error("reviewer.model must be a non-empty string");
    out.model = rec.model;
  }
  if (rec.timeoutMs !== undefined) {
    if (typeof rec.timeoutMs !== "number" || !Number.isFinite(rec.timeoutMs) || rec.timeoutMs < REVIEWER_TIMEOUT_MIN || rec.timeoutMs > REVIEWER_TIMEOUT_MAX) {
      throw new Error(`reviewer.timeoutMs must be a number between ${REVIEWER_TIMEOUT_MIN} and ${REVIEWER_TIMEOUT_MAX}`);
    }
    out.timeoutMs = rec.timeoutMs;
  }
  if (rec.maxInputChars !== undefined) {
    if (typeof rec.maxInputChars !== "number" || !Number.isFinite(rec.maxInputChars) || rec.maxInputChars < REVIEWER_MAX_INPUT_MIN || rec.maxInputChars > REVIEWER_MAX_INPUT_MAX) {
      throw new Error(`reviewer.maxInputChars must be a number between ${REVIEWER_MAX_INPUT_MIN} and ${REVIEWER_MAX_INPUT_MAX}`);
    }
    out.maxInputChars = rec.maxInputChars;
  }
  return out;
}

interface CachedReview {
  verdict: "allow" | "ask";
  reason: string;
  reviewerModel: string;
}

function findCachedReview(db: Database, sessionId: string, callHash: string): CachedReview | null {
  let rows: { payload: string }[];
  try {
    rows = db
      .query(
        "SELECT payload FROM events WHERE kind = 'approval.reviewed' AND json_extract(payload, '$.sessionId') = ? AND json_extract(payload, '$.callHash') = ? AND json_extract(payload, '$.reason') <> 'reviewer-unavailable' ORDER BY id DESC LIMIT 1",
      )
      .all(sessionId, callHash) as { payload: string }[];
  } catch {
    return null;
  }
  if (rows.length === 0) return null;
  try {
    const payload = JSON.parse(rows[0].payload) as { verdict?: unknown; reason?: unknown; reviewerModel?: unknown };
    if ((payload.verdict === "allow" || payload.verdict === "ask") && typeof payload.reason === "string" && typeof payload.reviewerModel === "string") {
      return { verdict: payload.verdict, reason: payload.reason, reviewerModel: payload.reviewerModel };
    }
  } catch {
    return null;
  }
  return null;
}

function logReviewed(input: {
  db: Database;
  runId: string;
  askId: string;
  sessionId: string;
  callHash: string;
  category: string;
  verdict: "allow" | "ask";
  reason: string;
  reviewerModel: string;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  cacheHit: boolean;
}): void {
  appendEvent(
    input.db,
    input.runId,
    "approval.reviewed",
    {
      askId: input.askId,
      sessionId: input.sessionId,
      callHash: input.callHash,
      category: input.category,
      verdict: input.verdict,
      reason: input.reason,
      reviewerModel: input.reviewerModel,
      tokensIn: input.tokensIn,
      tokensOut: input.tokensOut,
      cacheHit: input.cacheHit,
    },
    {
      actor: "kernel",
      tokensIn: input.tokensIn,
      tokensOut: input.tokensOut,
      costUsd: input.costUsd,
    },
  );
}

export async function runReviewer(input: {
  db: Database;
  runId: string;
  sessionId: string;
  provider: Provider;
  model: string;
  reviewer?: ReviewerConfig;
  verdict: Verdict;
  tool: string;
  args: unknown;
  todo: readonly TodoItem[];
  nodeId: string;
  proposalEventId: number | undefined;
  headers?: Record<string, string>;
}): Promise<Verdict> {
  const { db, runId, sessionId, provider, verdict, tool, args, todo, nodeId, proposalEventId } = input;
  void nodeId;
  if (!reviewerMayAnswer(verdict)) return verdict;
  const category = verdict.permission?.category ?? "always_ask_class";
  const person = personMessages(db, runId);
  const callHash = callHashFor({
    sessionId,
    tool,
    args,
    classification: verdict.classification ?? "unknown",
    effectClass: verdict.effectiveEffectClass ?? "unknown",
    abs: verdict.abs,
    todo,
    latestPersonTextId: latestPersonTextId(person),
  });
  const askId = `review:${runId}:${proposalEventId ?? 0}`;
  const timeoutMs = input.reviewer?.timeoutMs ?? REVIEWER_TIMEOUT_DEFAULT;
  const maxInputChars = input.reviewer?.maxInputChars ?? REVIEWER_MAX_INPUT_DEFAULT;
  const reviewerModel = input.reviewer?.model ?? input.model;

  const cached = findCachedReview(db, sessionId, callHash);
  if (cached) {
    logReviewed({
      db, runId, askId, sessionId, callHash, category,
      verdict: cached.verdict, reason: cached.reason, reviewerModel: cached.reviewerModel,
      tokensIn: 0, tokensOut: 0, costUsd: 0, cacheHit: true,
    });
    if (cached.verdict === "allow") {
      return { ...verdict, verdict: "allow", autoApprovedBy: "reviewer", reviewReason: cached.reason, reviewerModel: cached.reviewerModel };
    }
    return { ...verdict, verdict: "ask", reviewReason: cached.reason, reviewerModel: cached.reviewerModel };
  }

  const built = buildReviewInput({ db, runId, tool, args, verdict, todo, maxInputChars, person });
  if ("oversize" in built) {
    logReviewed({
      db, runId, askId, sessionId, callHash, category,
      verdict: "ask", reason: "reviewer-oversize", reviewerModel,
      tokensIn: 0, tokensOut: 0, costUsd: 0, cacheHit: false,
    });
    return { ...verdict, verdict: "ask", reason: "reviewer-oversize", reviewReason: "reviewer-oversize", reviewerModel };
  }

  let text = "";
  let tokensIn = 0;
  let tokensOut = 0;
  let costUsd = 0;
  let failed = false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await assembleResponse(
      provider.send(
        {
          body: {
            model: reviewerModel,
            messages: [
              { role: "system", content: REVIEW_SYSTEM },
              { role: "user", content: built.fullText },
            ],
            temperature: 0,
            max_tokens: 2000,
          },
          toolNames: [],
          ...(input.headers ? { headers: input.headers } : {}),
        },
        ctrl.signal,
      ),
      { toolNames: [], idPrefix: "review" },
    );
    if (resp.error) {
      failed = true;
    } else {
      text = resp.text;
      tokensIn = resp.usage?.inputTokens ?? 0;
      tokensOut = resp.usage?.outputTokens ?? 0;
      costUsd = resp.usage?.priceUsd ?? resp.usage?.providerCostUsd ?? 0;
      if (text.trim().length === 0) failed = true;
    }
  } catch {
    failed = true;
  } finally {
    clearTimeout(timer);
  }
  if (failed) {
    logReviewed({
      db, runId, askId, sessionId, callHash, category,
      verdict: "ask", reason: "reviewer-unavailable", reviewerModel,
      tokensIn, tokensOut, costUsd, cacheHit: false,
    });
    return { ...verdict, verdict: "ask", reason: "reviewer-unavailable", reviewReason: "reviewer-unavailable", reviewerModel };
  }
  const parsed = parseReviewerText(text);
  if (!parsed.ok) {
    logReviewed({
      db, runId, askId, sessionId, callHash, category,
      verdict: "ask", reason: "reviewer-unparseable", reviewerModel,
      tokensIn, tokensOut, costUsd, cacheHit: false,
    });
    return { ...verdict, verdict: "ask", reason: "reviewer-unparseable", reviewReason: "reviewer-unparseable", reviewerModel };
  }
  logReviewed({
    db, runId, askId, sessionId, callHash, category,
    verdict: parsed.verdict!, reason: parsed.reason!, reviewerModel,
    tokensIn, tokensOut, costUsd, cacheHit: false,
  });
  if (parsed.verdict === "allow") {
    return { ...verdict, verdict: "allow", autoApprovedBy: "reviewer", reviewReason: parsed.reason, reviewerModel };
  }
  return { ...verdict, verdict: "ask", reviewReason: parsed.reason, reviewerModel };
}
