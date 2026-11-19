import { postChat } from "../http.ts";
import type { Probe, ProbeContext, ProbeResult } from "../types.ts";
import {
  extractFirstChoice,
  GET_WEATHER_TOOL,
  parseMessageCalls,
  responseText,
  withMaxTokens,
} from "./tool-helpers.ts";

export const parallelProbe: Probe = {
  name: "parallel",
  async run(ctx: ProbeContext): Promise<ProbeResult> {
    const baseBody = {
      model: ctx.model,
      messages: [
        {
          role: "user",
          content: "What is the weather in Tokyo and Paris in one turn? Call the get_weather tool for both cities.",
        },
      ],
      tools: [GET_WEATHER_TOOL],
      ...withMaxTokens(ctx, 256),
    };

    const r1 = await postChat(ctx, { ...baseBody, parallel_tool_calls: true }, { stream: false });
    if (r1.status === 0) {
      return { status: "error", detail: r1.error ?? "HTTP 0" };
    }

    let res = r1;
    let parallelParamRejected = false;

    if (r1.status === 400) {
      const r2 = await postChat(ctx, baseBody, { stream: false });
      const mentionsParam = /\bparallel_tool_calls\b/i.test(responseText(r1));
      if (r2.status === 200 || mentionsParam) {
        parallelParamRejected = true;
      }
      if (r2.status === 200) {
        res = r2;
      } else if (r2.status === 0) {
        return { status: "error", detail: r2.error ?? "HTTP 0", observed: { parallelParamRejected } };
      } else {
        return {
          status: r2.status >= 500 ? "error" : "fail",
          detail: `HTTP ${r2.status}`,
          observed: { parallelParamRejected },
        };
      }
    } else if (r1.status >= 500) {
      return { status: "error", detail: `HTTP ${r1.status}`, observed: { parallelParamRejected } };
    } else if (r1.status < 200 || r1.status >= 300) {
      return { status: "fail", detail: `HTTP ${r1.status}`, observed: { parallelParamRejected } };
    }

    const choice = extractFirstChoice(res.json);
    if (res.error === "invalid_json" || !choice) {
      return {
        status: "error",
        detail: res.error ?? "missing choices[0].message",
        observed: { parallelParamRejected },
      };
    }

    const parsed = parseMessageCalls(choice.message, choice.finishReason, ["get_weather"]);
    if (parsed.calls.length >= 2) {
      return {
        status: "pass",
        observed: { parallelToolCalls: true, parallelParamRejected },
      };
    }
    if (parsed.calls.length === 1) {
      return {
        status: "pass",
        observed: { parallelToolCalls: false, parallelParamRejected },
      };
    }

    return {
      status: "fail",
      detail: parsed.broken[0]?.error ?? "no tool calls returned",
      observed: { parallelParamRejected },
    };
  },
};
