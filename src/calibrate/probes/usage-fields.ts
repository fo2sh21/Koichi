import { postChat, type HttpResponse } from "../http.ts";
import type { Probe, ProbeContext, ProbeResult } from "../types.ts";
import { extractFirstChoice, isRecord, withMaxTokens } from "./tool-helpers.ts";
import { detectReasoningField, extractCachedField, extractUsageTokens } from "./usage-helpers.ts";

function isServerOrTransportError(res: HttpResponse): boolean {
  return res.status === 0 || res.status >= 500;
}

function isOk(res: HttpResponse): boolean {
  return res.status >= 200 && res.status < 300;
}

function inspectStream(chunks: unknown[]): {
  streamUsage: boolean;
  cachedTokensField: string | null;
  reasoningField: "reasoning_content" | "reasoning" | null;
} {
  let streamUsage = false;
  let cachedTokensField: string | null = null;
  let reasoningField: "reasoning_content" | "reasoning" | null = null;

  for (const chunk of chunks) {
    if (!isRecord(chunk)) continue;
    if (extractUsageTokens(chunk).hasUsage) {
      streamUsage = true;
    }
    if (cachedTokensField === null) {
      const cached = extractCachedField(chunk);
      if (cached) cachedTokensField = cached.path;
    }
    if (reasoningField === null) {
      const choices = Array.isArray(chunk.choices) ? chunk.choices : undefined;
      const choice = choices && isRecord(choices[0]) ? choices[0] : undefined;
      const delta = choice && isRecord(choice.delta) ? choice.delta : undefined;
      reasoningField = detectReasoningField(delta);
    }
  }

  return { streamUsage, cachedTokensField, reasoningField };
}

function rejectsStreamOptions(res: HttpResponse): boolean {
  if (res.status < 400 || res.status >= 500) return false;
  const text = res.text ?? (res.json !== undefined ? JSON.stringify(res.json) : "");
  return /stream_options|include_usage/i.test(text);
}

export const usageFieldsProbe: Probe = {
  name: "usage-fields",
  async run(ctx: ProbeContext): Promise<ProbeResult> {
    const baseBody = {
      model: ctx.model,
      messages: [{ role: "user", content: "Reply with OK" }],
      ...withMaxTokens(ctx, 64),
    };

    const streamRes = await postChat(
      ctx,
      { ...baseBody, stream_options: { include_usage: true } },
      { stream: true },
    );
    const nonStreamRes = await postChat(ctx, baseBody, { stream: false });

    const streamOk = isOk(streamRes);
    const nonStreamOk = isOk(nonStreamRes);

    if (!streamOk && !nonStreamOk) {
      if (isServerOrTransportError(streamRes) && isServerOrTransportError(nonStreamRes)) {
        return {
          status: "error",
          detail: streamRes.error ?? nonStreamRes.error ?? `HTTP ${streamRes.status || nonStreamRes.status}`,
        };
      }
      return {
        status: "fail",
        detail: `stream: HTTP ${streamRes.status}; non-stream: HTTP ${nonStreamRes.status}`,
      };
    }

    const streamed = streamOk && streamRes.sse !== undefined && streamRes.error === undefined;
    const streamInfo = streamed
      ? inspectStream(streamRes.sse!)
      : {
          streamUsage: rejectsStreamOptions(streamRes) ? false : undefined,
          cachedTokensField: null,
          reasoningField: null,
        };

    let cachedTokensField: string | null = null;
    let reasoningField: "reasoning_content" | "reasoning" | null = null;

    if (nonStreamOk && nonStreamRes.json !== undefined) {
      const cached = extractCachedField(nonStreamRes.json);
      if (cached) cachedTokensField = cached.path;
      const choice = extractFirstChoice(nonStreamRes.json);
      if (choice) reasoningField = detectReasoningField(choice.message);
    } else if (streamOk && streamRes.json !== undefined) {
      const cached = extractCachedField(streamRes.json);
      if (cached) cachedTokensField = cached.path;
      const choice = extractFirstChoice(streamRes.json);
      if (choice) reasoningField = detectReasoningField(choice.message);
    }

    cachedTokensField ??= streamInfo.cachedTokensField;
    reasoningField ??= streamInfo.reasoningField;

    return {
      status: "pass",
      observed: {
        ...(streamInfo.streamUsage !== undefined ? { streamUsage: streamInfo.streamUsage } : {}),
        cachedTokensField,
        reasoningField,
      },
    };
  },
};
