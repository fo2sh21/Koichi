import type { OpenAsk, Row, ToolReview } from "./rows.ts";

export function reviewLine(review: ToolReview): string {
  const first = (review.reason.split("\n")[0] ?? "").replace(/\s+/g, " ").trim();
  const clipped = first.length > 240 ? `${first.slice(0, 239)}…` : first;
  const label = { allow: "auto-approved", refuse: "reviewer refused", ask: "reviewer asked" }[review.verdict];
  return `${label}: ${clipped}`;
}

export const REVIEW_REASON_MAX_LINES = 8;
export const DIFF_PREVIEW_MAX_LINES = 10;

export function isReasonTruncated(reason: string | undefined): boolean {
  return reason !== undefined && reason.split("\n").length > REVIEW_REASON_MAX_LINES;
}

export function isDiffTruncated(diff: string | undefined): boolean {
  return diff !== undefined && diff.split("\n").length > DIFF_PREVIEW_MAX_LINES;
}

export function reviewReasonLines(reason: string, maxLines: number = REVIEW_REASON_MAX_LINES): string[] {
  const raw = reason.split("\n");
  const shown = raw.length > maxLines ? raw.slice(0, maxLines) : raw;
  const lines = [`reviewer asked: ${shown[0] ?? ""}`, ...shown.slice(1)];
  if (raw.length > maxLines) lines.push(`... reason truncated (${raw.length - maxLines} more lines, v to view)`);
  return lines;
}

export function proposalIdOfAskId(askId: string): string | null {
  const match = /^p([0-9]+)(?:-[0-9]+)?$/.exec(askId);
  return match?.[1] ?? null;
}

export function applyReviewed(
  rowsByItem: Map<string, Row>,
  asks: Map<string, OpenAsk>,
  item: { itemId: string; verdict: ToolReview["verdict"]; reason: string },
): void {
  const row = rowsByItem.get(item.itemId);
  if (row !== undefined && row.kind === "tool") row.review = { verdict: item.verdict, reason: item.reason };
  if (item.verdict !== "ask") return;
  for (const ask of asks.values()) {
    if (proposalIdOfAskId(ask.askId) === item.itemId) ask.reviewReason = item.reason;
  }
}

export function applyReviewToAsk(rowsByItem: Map<string, Row>, asks: Map<string, OpenAsk>, askId: string): void {
  const proposalId = proposalIdOfAskId(askId);
  if (proposalId === null) return;
  const row = rowsByItem.get(proposalId);
  const ask = asks.get(askId);
  if (row?.kind === "tool" && row.review !== undefined && row.review.verdict === "ask" && ask !== undefined) {
    ask.reviewReason = row.review.reason;
  }
}
