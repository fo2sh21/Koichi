import type { FinishReason, ProviderErrorKind, StreamEvent, Usage } from "./types.ts";

type ErrorEvent = Extract<StreamEvent, { type: "error" }>;

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function malformed(message: string): ErrorEvent {
  return { type: "error", kind: "malformed_response", message, fallbackEligible: false, attempts: 1 };
}

function mapErrorKind(errType: unknown): ProviderErrorKind {
  if (errType === "overloaded_error" || errType === "api_error") return "server";
  if (errType === "rate_limit_error") return "rate_limited";
  return "malformed_response";
}

function mapAnthropicError(err: unknown): ErrorEvent {
  const e = isObj(err) ? err : undefined;
  const errType = typeof e?.type === "string" && e.type !== "" ? e.type : "unknown_error";
  const errMsg = typeof e?.message === "string" && e.message !== "" ? e.message : "";
  const kind = mapErrorKind(errType);
  return {
    type: "error",
    kind,
    message: errMsg ? `${errType}: ${errMsg}` : errType,
    fallbackEligible: kind === "server" || kind === "rate_limited",
    attempts: 1,
  };
}

function mapStop(raw: unknown): FinishReason | undefined {
  if (typeof raw !== "string") return undefined;
  if (raw === "end_turn" || raw === "stop_sequence") return "stop";
  if (raw === "tool_use") return "tool_calls";
  if (raw === "max_tokens" || raw === "model_context_window_exceeded") return "length";
  if (raw === "refusal") return "content_filter";
  return "other";
}

function mergeUsage(base: Record<string, unknown>, next: unknown): Record<string, unknown> {
  if (!isObj(next)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(next)) {
    if (v !== undefined && v !== null) out[k] = v;
  }
  return out;
}

export function mapAnthropicUsage(u: unknown): Usage | undefined {
  if (!isObj(u)) return undefined;
  const baseInput = num(u.input_tokens);
  const outputTokens = num(u.output_tokens);
  if (baseInput === undefined || outputTokens === undefined) return undefined;
  const cacheCreate = num(u.cache_creation_input_tokens);
  const cacheRead = num(u.cache_read_input_tokens);
  const usage: Usage = {
    inputTokens: baseInput + (cacheCreate ?? 0) + (cacheRead ?? 0),
    outputTokens,
  };
  if (cacheRead !== undefined) usage.cacheReadTokens = cacheRead;
  if (cacheCreate !== undefined) usage.cacheWriteTokens = cacheCreate;
  return usage;
}

export function createAnthropicStreamParser(): (chunk: unknown) => StreamEvent[] {
  let startUsage: Record<string, unknown> = {};
  let usageEmitted = false;
  let contentStarted = false;
  const blocks = new Map<number, { type: string; emitted: boolean }>();

  return (chunk: unknown): StreamEvent[] => {
    if (!isObj(chunk)) return [malformed("response is not a JSON object")];
    switch (chunk.type) {
      case "message_start": {
        if (isObj(chunk.message) && isObj(chunk.message.usage)) {
          startUsage = mergeUsage(startUsage, chunk.message.usage);
        }
        return [];
      }
      case "content_block_start": {
        const index = num(chunk.index);
        const cb = chunk.content_block;
        if (index === undefined || !isObj(cb)) return [];
        contentStarted = true;
        switch (cb.type) {
          case "thinking": {
            const thinking = typeof cb.thinking === "string" ? cb.thinking : "";
            const sig = typeof cb.signature === "string" && cb.signature !== "" ? cb.signature : undefined;
            if (thinking !== "" || sig !== undefined) {
              blocks.set(index, { type: "thinking", emitted: true });
              return [{ type: "reasoning", field: "thinking", delta: thinking, block: index, ...(sig ? { signature: sig } : {}) }];
            }
            blocks.set(index, { type: "thinking", emitted: false });
            return [];
          }
          case "redacted_thinking": {
            const data = typeof cb.data === "string" ? cb.data : "";
            blocks.set(index, { type: "redacted_thinking", emitted: true });
            return [{ type: "reasoning", field: "redacted_thinking", delta: "", block: index, redactedData: data }];
          }
          case "text": {
            const text = typeof cb.text === "string" ? cb.text : "";
            blocks.set(index, { type: "text", emitted: text !== "" });
            return text !== "" ? [{ type: "text", delta: text, block: index }] : [];
          }
          case "tool_use": {
            blocks.set(index, { type: "tool_use", emitted: true });
            const ev: StreamEvent = { type: "tool_call", index };
            if (typeof cb.id === "string" && cb.id !== "") ev.id = cb.id;
            if (typeof cb.name === "string" && cb.name !== "") ev.name = cb.name;
            return [ev];
          }
          default:
            blocks.set(index, { type: String(cb.type), emitted: true });
            return [];
        }
      }
      case "content_block_delta": {
        const index = num(chunk.index);
        const d = chunk.delta;
        if (index === undefined || !isObj(d)) return [];
        const blk = blocks.get(index);
        switch (d.type) {
          case "thinking_delta":
            if (typeof d.thinking === "string" && (d.thinking !== "" || (blk && !blk.emitted))) {
              if (blk) blk.emitted = true;
              contentStarted = true;
              return [{ type: "reasoning", field: "thinking", delta: d.thinking, block: index }];
            }
            return [];
          case "signature_delta":
            if (typeof d.signature === "string" && d.signature !== "") {
              if (blk) blk.emitted = true;
              contentStarted = true;
              return [{ type: "reasoning", field: "thinking", delta: "", block: index, signature: d.signature }];
            }
            return [];
          case "text_delta":
            if (typeof d.text === "string" && d.text !== "") {
              if (blk) blk.emitted = true;
              contentStarted = true;
              return [{ type: "text", delta: d.text, block: index }];
            }
            return [];
          case "input_json_delta":
            if (typeof d.partial_json === "string" && d.partial_json !== "") {
              if (blk) blk.emitted = true;
              contentStarted = true;
              return [{ type: "tool_call", index, argsDelta: d.partial_json }];
            }
            return [];
          default:
            return [];
        }
      }
      case "content_block_stop": {
        const index = num(chunk.index);
        if (index === undefined) return [];
        const blk = blocks.get(index);
        if (blk && blk.type === "thinking" && !blk.emitted) {
          blk.emitted = true;
          return [{ type: "reasoning", field: "thinking", delta: "", block: index }];
        }
        return [];
      }
      case "message_delta": {
        const out: StreamEvent[] = [];
        if (isObj(chunk.delta)) {
          const finish = mapStop(chunk.delta.stop_reason);
          if (finish) out.push({ type: "finish", reason: finish, rawReason: chunk.delta.stop_reason as string });
        }
        if (!usageEmitted) {
          const usage = mapAnthropicUsage(mergeUsage(startUsage, chunk.usage));
          if (usage) {
            usageEmitted = true;
            out.push({ type: "usage", usage });
          }
        }
        return out;
      }
      case "message_stop": {
        const out: StreamEvent[] = [];
        for (const [index, blk] of blocks) {
          if (blk.type === "thinking" && !blk.emitted) {
            blk.emitted = true;
            out.push({ type: "reasoning", field: "thinking", delta: "", block: index });
          }
        }
        return out;
      }
      case "error": {
        const ev = mapAnthropicError(chunk.error);
        if (contentStarted) ev.fallbackEligible = false;
        return [ev];
      }
      default:
        return [];
    }
  };
}

export function anthropicMessageEvents(msg: unknown): StreamEvent[] {
  if (!isObj(msg)) return [malformed("response is not a JSON object")];
  if (msg.type === "error") return [mapAnthropicError(msg.error)];
  if (!Array.isArray(msg.content)) return [malformed("malformed_wire_response: missing content")];

  const out: StreamEvent[] = [];
  msg.content.forEach((b, index) => {
    if (!isObj(b)) return;
    switch (b.type) {
      case "thinking": {
        const thinking = typeof b.thinking === "string" ? b.thinking : "";
        const sig = typeof b.signature === "string" && b.signature !== "" ? b.signature : undefined;
        out.push({ type: "reasoning", field: "thinking", delta: thinking, block: index, ...(sig ? { signature: sig } : {}) });
        break;
      }
      case "redacted_thinking": {
        const data = typeof b.data === "string" ? b.data : "";
        out.push({ type: "reasoning", field: "redacted_thinking", delta: "", block: index, redactedData: data });
        break;
      }
      case "text":
        if (typeof b.text === "string" && b.text !== "") out.push({ type: "text", delta: b.text, block: index });
        break;
      case "tool_use": {
        const ev: StreamEvent = { type: "tool_call", index };
        if (typeof b.id === "string" && b.id !== "") ev.id = b.id;
        if (typeof b.name === "string" && b.name !== "") ev.name = b.name;
        if (b.input !== undefined && b.input !== null) ev.args = b.input;
        out.push(ev);
        break;
      }
    }
  });
  const finish = mapStop(msg.stop_reason);
  if (finish) out.push({ type: "finish", reason: finish, rawReason: msg.stop_reason as string });
  const usage = mapAnthropicUsage(msg.usage);
  if (usage) out.push({ type: "usage", usage });
  return out;
}
