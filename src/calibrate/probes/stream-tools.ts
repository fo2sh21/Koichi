import { postChat } from "../http.ts";
import type { Probe, ProbeContext, ProbeResult } from "../types.ts";
import { GET_WEATHER_TOOL, isRecord, withMaxTokens } from "./tool-helpers.ts";

export const streamToolsProbe: Probe = {
  name: "stream-tools",
  async run(ctx: ProbeContext): Promise<ProbeResult> {
    const res = await postChat(
      ctx,
      {
        model: ctx.model,
        messages: [{ role: "user", content: "What is the weather in Tokyo? Reply using the get_weather tool." }],
        tools: [GET_WEATHER_TOOL],
        stream_options: { include_usage: true },
        ...withMaxTokens(ctx, 256),
      },
      { stream: true },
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

    if (res.sse === undefined) {
      if (res.error) {
        return { status: "error", detail: res.error };
      }
      return { status: "pass", detail: "non-streaming response", observed: { streaming: false } };
    }

    if (res.error) {
      return {
        status: "error",
        detail: res.error,
        ...(res.sse.length > 0 ? { observed: { streaming: true } } : {}),
      };
    }

    if (res.sse.length === 0) {
      return { status: "fail", detail: "empty SSE stream", observed: { streaming: false } };
    }

    let sawToolCall = false;
    const argChunkCounts = new Map<number, number>();
    for (const chunk of res.sse) {
      if (!isRecord(chunk)) continue;
      const choices = Array.isArray(chunk.choices) ? chunk.choices : undefined;
      const choice = choices && isRecord(choices[0]) ? choices[0] : undefined;
      const delta = choice && isRecord(choice.delta) ? choice.delta : undefined;
      if (!delta || !Array.isArray(delta.tool_calls)) continue;

      delta.tool_calls.forEach((tc, pos) => {
        if (!isRecord(tc)) return;
        sawToolCall = true;
        const idx = typeof tc.index === "number" ? tc.index : pos;
        const fn = isRecord(tc.function) ? tc.function : undefined;
        const args = fn?.arguments;
        const hasArgChunk = typeof args === "string" ? args.length > 0 : args !== undefined && args !== null;
        if (hasArgChunk) {
          argChunkCounts.set(idx, (argChunkCounts.get(idx) ?? 0) + 1);
        }
      });
    }

    if (!sawToolCall) {
      return { status: "pass", observed: { streaming: true } };
    }

    const streamingToolCalls = [...argChunkCounts.values()].some((count) => count >= 2);
    return {
      status: "pass",
      observed: { streaming: true, streamingToolCalls },
    };
  },
};
