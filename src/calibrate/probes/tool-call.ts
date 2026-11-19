import { postChat } from "../http.ts";
import type { Probe, ProbeContext, ProbeResult } from "../types.ts";
import { extractFirstChoice, GET_WEATHER_TOOL, parseMessageCalls, withMaxTokens } from "./tool-helpers.ts";

export const toolCallProbe: Probe = {
  name: "tool-call",
  async run(ctx: ProbeContext): Promise<ProbeResult> {
    const res = await postChat(
      ctx,
      {
        model: ctx.model,
        messages: [{ role: "user", content: "What is the weather in Tokyo? Reply using the get_weather tool." }],
        tools: [GET_WEATHER_TOOL],
        ...withMaxTokens(ctx, 256),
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

    const choice = extractFirstChoice(res.json);
    if (res.error === "invalid_json" || !choice) {
      return { status: "error", detail: res.error ?? "missing choices[0].message" };
    }

    const parsed = parseMessageCalls(choice.message, choice.finishReason, ["get_weather"]);
    if (parsed.calls.length > 0) {
      return { status: "pass", observed: { toolCallMode: parsed.parsedVia } };
    }

    const detail = parsed.broken[0]?.error ?? (parsed.truncatedCall ? "truncated" : "no tool call returned");
    return { status: "fail", detail, observed: { toolCallMode: "none" } };
  },
};
