import { postChat } from "../http.ts";
import type { Probe, ProbeContext, ProbeResult } from "../types.ts";
import { isRecord, withMaxTokens } from "./tool-helpers.ts";
import { buildWordFiller, extractUsageTokens } from "./usage-helpers.ts";

const DEFAULT_CONTEXT_PROBE_TOKENS = 8000;
const CHARS_PER_TOKEN = 4;
const TRUNCATION_RATIO = 0.6;

export const effectiveContextProbe: Probe = {
  name: "effective-context",
  async run(ctx: ProbeContext): Promise<ProbeResult> {
    const rawTarget = ctx.contextProbeTokens;
    const targetTokens =
      typeof rawTarget === "number" && Number.isFinite(rawTarget) && rawTarget > 0
        ? Math.floor(rawTarget)
        : DEFAULT_CONTEXT_PROBE_TOKENS;

    const suffix = "\n\nReply with OK.";
    const filler = buildWordFiller(Math.max(16, targetTokens * CHARS_PER_TOKEN - suffix.length));
    const prompt = `${filler}${suffix}`;
    const estimatedTokens = Math.max(1, Math.round(prompt.length / CHARS_PER_TOKEN));

    const res = await postChat(
      ctx,
      {
        model: ctx.model,
        messages: [{ role: "user", content: prompt }],
        ...withMaxTokens(ctx, 16),
      },
      { stream: false },
    );

    if (res.status === 0) {
      return { status: "error", detail: res.error ?? "HTTP 0" };
    }
    if (res.status >= 500) {
      return { status: "error", detail: `HTTP ${res.status}` };
    }
    if (res.status < 200 || res.status >= 300) {
      return { status: "fail", detail: `HTTP ${res.status}` };
    }
    if (res.error === "invalid_json" || !isRecord(res.json)) {
      return { status: "error", detail: res.error ?? "invalid JSON response" };
    }

    const usage = extractUsageTokens(res.json);
    if (!usage.hasUsage || usage.promptTokens === undefined) {
      return { status: "unsupported", detail: "no usage.prompt_tokens reported" };
    }

    if (usage.promptTokens < estimatedTokens * TRUNCATION_RATIO) {
      return {
        status: "pass",
        detail: "truncated",
        observed: { effectiveContext: usage.promptTokens },
      };
    }

    return {
      status: "pass",
      observed: { effectiveContextAtLeast: usage.promptTokens },
    };
  },
};
