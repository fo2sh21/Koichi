// One model.response per completed response, never per token.
import type { ReasoningBlock } from "../core/transcript.ts";
import { parseToolCalls, type NativeCall } from "./parse-tools.ts";
import type { AssembledResponse, FallbackHop, FinishReason, HealCause, StreamEvent, StubControl, Usage } from "./types.ts";

export interface AssembleOptions {
  toolNames: readonly string[];
  idPrefix?: string;
  onDelta?: (e: StreamEvent) => void;
}

export async function assembleResponse(stream: AsyncIterable<StreamEvent>, opts: AssembleOptions): Promise<AssembledResponse> {
  let text = "";
  // Insertion order is the order fields first appeared; an empty field still counts (passback keeps empty blocks).
  const reasoning = new Map<"reasoning_content" | "reasoning", string>();
  const native = new Map<number, NativeCall & { argText: string; argObj?: unknown }>();
  let finish: FinishReason | undefined;
  let usage: Usage | undefined;
  let error: AssembledResponse["error"];
  let stubControl: StubControl | undefined;
  const degraded: HealCause[] = [];
  const fallbacks: FallbackHop[] = [];

  for await (const e of stream) {
    opts.onDelta?.(e);
    switch (e.type) {
      case "text":
        text += e.delta;
        break;
      case "reasoning":
        reasoning.set(e.field, (reasoning.get(e.field) ?? "") + e.delta);
        break;
      case "tool_call": {
        const cur = native.get(e.index) ?? { index: e.index, argText: "" };
        if (e.id) cur.id = e.id;
        if (e.name) cur.name = (cur.name ?? "") + e.name;
        if (e.argsDelta) cur.argText += e.argsDelta;
        if (e.args !== undefined) cur.argObj = e.args;
        native.set(e.index, cur);
        break;
      }
      case "usage":
        usage = e.usage;
        break;
      case "finish":
        finish = e.reason;
        break;
      case "error":
        error = e;
        break;
      case "stub_control":
        stubControl = { ...stubControl, ...e.control };
        break;
      case "degraded":
        degraded.push(e.cause);
        break;
      case "fallback": {
        const { type: _type, ...hop } = e;
        fallbacks.push(hop);
        break;
      }
    }
  }

  const blocks: ReasoningBlock[] = [...reasoning].map(([field, t]) => ({ field, text: t }));
  if (error) {
    return { text, reasoning: blocks, toolCalls: [], brokenCalls: [], finishReason: finish ?? "other", truncated: false, usage, parsedVia: "none", degraded, fallbacks, error, ...(stubControl ? { stubControl } : {}) };
  }
  const finishReason = finish ?? "other";
  const nativeCalls: NativeCall[] = [...native.values()].map((c) => ({
    index: c.index,
    id: c.id,
    name: c.name,
    args: c.argObj !== undefined ? c.argObj : c.argText,
  }));
  const parsed = parseToolCalls({
    content: text,
    reasoningTexts: blocks.map((b) => b.text),
    nativeCalls,
    finishReason,
    toolNames: opts.toolNames,
    idPrefix: opts.idPrefix,
  });
  return {
    text,
    reasoning: blocks,
    toolCalls: parsed.calls,
    brokenCalls: parsed.broken,
    finishReason,
    truncated: finishReason === "length",
    usage,
    parsedVia: parsed.parsedVia,
    degraded,
    fallbacks,
    ...(stubControl ? { stubControl } : {}),
  };
}
