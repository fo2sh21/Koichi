import { assembleResponse } from "../../providers/assemble.ts";
import type { Provider } from "../../providers/types.ts";
import { MCP_REVIEW_LINE, REVIEW_SYSTEM, parseReviewerText, type ReviewerParse } from "./prompt.ts";

export interface ReviewReply {
  model: string;
  parsed?: ReviewerParse;
  failure?: "reviewer-unavailable" | "reviewer-unparseable";
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
}

export async function askReviewer(input: {
  provider: Provider;
  model: string;
  text: string;
  timeoutMs: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  mcp?: boolean;
}): Promise<ReviewReply> {
  const { provider, model, text, timeoutMs, headers } = input;
  const reply: ReviewReply = { model, tokensIn: 0, tokensOut: 0, costUsd: 0 };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const stop = input.signal ? AbortSignal.any([ctrl.signal, input.signal]) : ctrl.signal;
  try {
    const system = input.mcp ? `${REVIEW_SYSTEM}\n${MCP_REVIEW_LINE}` : REVIEW_SYSTEM;
    const body = {
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: text },
      ],
      temperature: 0,
      max_tokens: 2000,
    };
    const resp = await assembleResponse(provider.send({ body, toolNames: [], ...(headers ? { headers } : {}) }, stop), {
      toolNames: [],
      idPrefix: "review",
    });
    if (resp.error) return { ...reply, failure: "reviewer-unavailable" };
    reply.tokensIn = resp.usage?.inputTokens ?? 0;
    reply.tokensOut = resp.usage?.outputTokens ?? 0;
    reply.costUsd = resp.usage?.priceUsd ?? resp.usage?.providerCostUsd ?? 0;
    if (resp.text.trim().length === 0) return { ...reply, failure: "reviewer-unavailable" };
    const parsed = parseReviewerText(resp.text);
    return parsed.ok ? { ...reply, parsed } : { ...reply, failure: "reviewer-unparseable" };
  } catch {
    return { ...reply, failure: "reviewer-unavailable" };
  } finally {
    clearTimeout(timer);
  }
}
