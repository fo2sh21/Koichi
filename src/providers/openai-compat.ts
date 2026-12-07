// Posts the compiled body unchanged (its hash proves what was sent); tool_choice comes only from the compiler.
import { applyHeals, findHeal } from "./self-heal.ts";
import type { DialectProfile } from "./profiles.ts";
import { createHttpProvider, type ProviderTransportOptions } from "./transport.ts";
import type { FinishReason, HealCause, Provider, StreamEvent, Usage } from "./types.ts";

export type OpenAICompatOptions = ProviderTransportOptions;

type ErrorEvent = Extract<StreamEvent, { type: "error" }>;

function mapFinish(raw: unknown): FinishReason | undefined {
  if (typeof raw !== "string") return undefined;
  if (raw === "stop") return "stop";
  if (raw === "tool_calls" || raw === "function_call") return "tool_calls";
  if (raw === "length") return "length";
  if (raw === "content_filter") return "content_filter";
  return "other";
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);

export function mapUsage(u: unknown): Usage | undefined {
  if (typeof u !== "object" || u === null) return undefined;
  const o = u as Record<string, any>;
  const inputTokens = num(o.prompt_tokens);
  const outputTokens = num(o.completion_tokens);
  if (inputTokens === undefined || outputTokens === undefined) return undefined;
  const opencode = typeof o.opencode === "object" && o.opencode !== null ? (o.opencode as Record<string, unknown>) : undefined;
  const go = typeof opencode?.tokens === "object" && opencode.tokens !== null ? (opencode.tokens as Record<string, unknown>) : undefined;
  const usage: Usage = { inputTokens, outputTokens };
  const cacheRead = num(go?.cache_read) ?? num(o.prompt_tokens_details?.cached_tokens) ?? num(o.prompt_cache_hit_tokens);
  if (cacheRead !== undefined) usage.cacheReadTokens = cacheRead;
  const w5 = num(go?.cache_write_5m);
  const w1h = num(go?.cache_write_1h);
  if (w5 !== undefined || w1h !== undefined) usage.cacheWriteTokens = (w5 ?? 0) + (w1h ?? 0);
  const reasoning = num(go?.reasoning) ?? num(o.completion_tokens_details?.reasoning_tokens);
  if (reasoning !== undefined) usage.reasoningTokens = reasoning;
  const cost = num(o.cost);
  if (cost !== undefined) usage.providerCostUsd = cost;
  const listCost = num(opencode?.list_cost);
  if (listCost !== undefined) usage.listCostUsd = listCost;
  const allowance = num(opencode?.allowance);
  if (allowance !== undefined) usage.allowanceUsd = allowance;
  const billingSource = str(opencode?.billing_source);
  if (billingSource !== undefined) usage.billingSource = billingSource;
  return usage;
}

export function wireEvents(obj: unknown, streaming: boolean): StreamEvent[] {
  const out: StreamEvent[] = [];
  if (typeof obj !== "object" || obj === null) return [malformed("response is not a JSON object")];
  const o = obj as Record<string, any>;
  if (o.error) return [malformed(`provider_error: ${typeof o.error?.message === "string" ? o.error.message : JSON.stringify(o.error)}`)];
  const choice = Array.isArray(o.choices) ? o.choices[0] : undefined;
  const d = streaming ? choice?.delta : choice?.message;
  if (!streaming && (typeof d !== "object" || d === null)) return [malformed("malformed_wire_response: missing choices[0].message")];
  if (typeof d === "object" && d !== null) {
    if (typeof d.reasoning_content === "string") out.push({ type: "reasoning", field: "reasoning_content", delta: d.reasoning_content });
    if (typeof d.reasoning === "string") out.push({ type: "reasoning", field: "reasoning", delta: d.reasoning });
    if (typeof d.content === "string" && d.content !== "") out.push({ type: "text", delta: d.content });
    if (Array.isArray(d.tool_calls)) {
      d.tool_calls.forEach((tc: Record<string, any>, pos: number) => {
        const index = typeof tc?.index === "number" ? tc.index : pos;
        const a = tc?.function?.arguments;
        const e: StreamEvent = { type: "tool_call", index };
        if (typeof tc?.id === "string" && tc.id !== "") e.id = tc.id;
        if (typeof tc?.function?.name === "string" && tc.function.name !== "") e.name = tc.function.name;
        if (typeof a === "string") e.argsDelta = a;
        else if (a !== undefined && a !== null) e.args = a;
        out.push(e);
      });
    }
  }
  const finish = mapFinish(choice?.finish_reason);
  if (finish) out.push({ type: "finish", reason: finish, rawReason: choice.finish_reason });
  const usage = mapUsage(o.usage);
  if (usage) out.push({ type: "usage", usage });
  return out;
}

function malformed(message: string): ErrorEvent {
  return { type: "error", kind: "malformed_response", message, fallbackEligible: false, attempts: 1 };
}

export function createOpenAICompatProvider(profile: DialectProfile, opts: OpenAICompatOptions): Provider {
  const healed: HealCause[] = [];
  return createHttpProvider(profile, opts, {
    path: "/chat/completions",
    wire: "openai",
    headers: (apiKey, reqHeaders) => {
      const h: Record<string, string> = { "Content-Type": "application/json", ...reqHeaders };
      if (apiKey) h.Authorization = `Bearer ${apiKey}`;
      return h;
    },
    streamParser: () => (chunk) => wireEvents(chunk, true),
    messageEvents: (obj) => wireEvents(obj, false),
    prepareBody: (body) => applyHeals(body, healed),
    onBadRequest: (text, reqBody) => {
      const cause = findHeal(text, applyHeals(reqBody, healed), healed);
      if (!cause) return undefined;
      healed.push(cause);
      return { cause, body: applyHeals(reqBody, healed) };
    },
  });
}
