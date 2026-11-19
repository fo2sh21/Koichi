import { parseToolCalls, type NativeCall, type ParseResult } from "../../providers/parse-tools.ts";
import type { FinishReason } from "../../providers/types.ts";
import type { HttpResponse } from "../http.ts";
import type { ProbeContext } from "../types.ts";

export const GET_WEATHER_TOOL = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Get the current weather for a city.",
    parameters: {
      type: "object",
      properties: {
        city: { type: "string", description: "City name" },
      },
      required: ["city"],
    },
  },
} as const;

export const WRITE_NOTE_TOOL = {
  type: "function",
  function: {
    name: "write_note",
    description: "Write a note with the exact given text.",
    parameters: {
      type: "object",
      properties: {
        text: { type: "string", description: "Note text" },
      },
      required: ["text"],
    },
  },
} as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function responseText(res: HttpResponse): string {
  if (res.text !== undefined) return res.text;
  if (res.json !== undefined) return JSON.stringify(res.json);
  return "";
}

export function withMaxTokens(ctx: ProbeContext, limit: number): Record<string, number> {
  return { [ctx.maxTokensField ?? "max_tokens"]: limit };
}

export function mapFinish(raw: unknown): FinishReason {
  if (raw === "stop") return "stop";
  if (raw === "tool_calls" || raw === "function_call") return "tool_calls";
  if (raw === "length") return "length";
  if (raw === "content_filter") return "content_filter";
  return "other";
}

export function extractFirstChoice(
  json: unknown,
): { message: Record<string, unknown>; finishReason: FinishReason } | null {
  if (!isRecord(json)) return null;
  const choices = Array.isArray(json.choices) ? json.choices : undefined;
  const choice = choices && isRecord(choices[0]) ? choices[0] : undefined;
  if (!choice || !isRecord(choice.message)) return null;
  return {
    message: choice.message,
    finishReason: mapFinish(choice.finish_reason),
  };
}

function extractNativeCalls(rawToolCalls: unknown): NativeCall[] {
  if (!Array.isArray(rawToolCalls)) return [];
  return rawToolCalls.map((tc, pos) => {
    const o = isRecord(tc) ? tc : undefined;
    const fn = o && isRecord(o.function) ? o.function : undefined;
    return {
      index: typeof o?.index === "number" ? o.index : pos,
      id: typeof o?.id === "string" ? o.id : undefined,
      name: typeof fn?.name === "string" ? fn.name : undefined,
      args: fn ? fn.arguments : undefined,
    };
  });
}

export function parseMessageCalls(
  msg: Record<string, unknown>,
  finishReason: FinishReason,
  toolNames: readonly string[],
): ParseResult {
  const content = typeof msg.content === "string" ? msg.content : "";
  const reasoningTexts: string[] = [];
  if (typeof msg.reasoning_content === "string" && msg.reasoning_content.length > 0) {
    reasoningTexts.push(msg.reasoning_content);
  }
  if (typeof msg.reasoning === "string" && msg.reasoning.length > 0) {
    reasoningTexts.push(msg.reasoning);
  }

  const nativeCalls = extractNativeCalls(msg.tool_calls);
  if (nativeCalls.length > 0) {
    const nativeRes = parseToolCalls({
      content: "",
      reasoningTexts: [],
      nativeCalls,
      finishReason,
      toolNames,
    });
    if (nativeRes.calls.length > 0) return nativeRes;
    const textRes = parseToolCalls({
      content,
      reasoningTexts,
      nativeCalls: [],
      finishReason,
      toolNames,
    });
    if (textRes.calls.length > 0) return textRes;
    return nativeRes;
  }

  return parseToolCalls({
    content,
    reasoningTexts,
    nativeCalls: [],
    finishReason,
    toolNames,
  });
}
