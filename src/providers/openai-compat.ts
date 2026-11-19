// Posts the compiled body unchanged (its hash proves what was sent) and never sets tool_choice.
import type { PricingConfig } from "../config/pricing-config.ts";
import { backoffMs, classifyHttp, retryAfterMs } from "./errors.ts";
import { priceTurnWithSource, type PriceCatalogSource, type PriceTable } from "./pricing.ts";
import { applyHeals, findHeal } from "./self-heal.ts";
import type { DialectProfile } from "./profiles.ts";
import { sseData } from "./sse.ts";
import type { CompiledRequest, FinishReason, HealCause, Provider, StreamEvent, Usage } from "./types.ts";

export interface OpenAICompatOptions {
  apiKey?: string;
  env?: Record<string, string | undefined>;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  maxTransportRetries?: number;
  retryBaseDelayMs?: number;
  retryCapMs?: number;
  random: () => number;
  nowMs: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  prices?: PriceTable;
  pricing?: PricingConfig;
  catalog?: PriceCatalogSource;
}

type ErrorEvent = Extract<StreamEvent, { type: "error" }>;

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (ms <= 0 || signal.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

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

async function* bodyChunks(body: ReadableStream<Uint8Array>): AsyncIterable<Uint8Array> {
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

export function createOpenAICompatProvider(profile: DialectProfile, opts: OpenAICompatOptions): Provider {
  const env = opts.env ?? process.env;
  const apiKey = opts.apiKey ?? (profile.apiKeyEnv ? env[profile.apiKeyEnv] : undefined) ?? "";
  const url = `${(opts.baseUrl ?? profile.baseUrl).replace(/\/+$/, "")}/chat/completions`;
  const fetchFn = opts.fetchImpl ?? fetch;
  const maxRetries = Math.max(0, Math.floor(opts.maxTransportRetries ?? 2));
  const backoff = { baseMs: Math.max(0, opts.retryBaseDelayMs ?? 500), capMs: opts.retryCapMs ?? 30_000, random: opts.random };
  const sleep = opts.sleep ?? defaultSleep;
  const healed: HealCause[] = [];

  return {
    id: profile.id,
    capabilities: { streaming: profile.streaming, streamingToolCalls: profile.streamingToolCalls, passBack: profile.passBack },
    async *send(req: CompiledRequest, signal: AbortSignal): AsyncIterable<StreamEvent> {
      if (profile.keyRequired && !apiKey) {
        yield { type: "error", kind: "missing_key", message: `${profile.apiKeyEnv ?? "an API key"} is not set`, fallbackEligible: false, attempts: 0 };
        return;
      }
      const headers: Record<string, string> = { "Content-Type": "application/json", ...req.headers };
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
      let body = JSON.stringify(applyHeals(req.body, healed));
      const model = typeof req.body.model === "string" ? req.body.model : undefined;
      const withPrice = (ev: StreamEvent): StreamEvent => {
        if (ev.type !== "usage") return ev;
        if (
          opts.prices === undefined &&
          opts.catalog === undefined &&
          opts.pricing === undefined &&
          ev.usage.listCostUsd === undefined &&
          !(profile.reportsPrice === true && ev.usage.providerCostUsd !== undefined)
        ) {
          return ev;
        }
        const priced = priceTurnWithSource(ev.usage, {
          profile,
          model,
          ...(opts.prices !== undefined ? { table: opts.prices } : {}),
          ...(opts.pricing !== undefined ? { pricing: opts.pricing } : {}),
          ...(opts.catalog !== undefined ? { catalog: opts.catalog } : {}),
          nowMs: opts.nowMs(),
        });
        return {
          type: "usage",
          usage: {
            ...ev.usage,
            priceUsd: priced.usd,
            ...(priced.source !== undefined ? { priceSource: priced.source } : {}),
          },
        };
      };

      for (let attempt = 0; ; attempt++) {
        const attempts = attempt + 1;
        if (signal.aborted) {
          yield { type: "error", kind: "aborted", message: "request aborted", fallbackEligible: false, attempts: attempt };
          return;
        }
        let res: Response;
        try {
          res = await fetchFn(url, { method: "POST", headers, body, signal });
        } catch (e) {
          if (signal.aborted) {
            yield { type: "error", kind: "aborted", message: "request aborted", fallbackEligible: false, attempts };
            return;
          }
          if (attempt < maxRetries) {
            await sleep(backoffMs(attempt, backoff), signal);
            continue;
          }
          yield { type: "error", kind: "network", message: e instanceof Error ? e.message : String(e), fallbackEligible: true, attempts };
          return;
        }

        if (!res.ok) {
          const text = await res.text().catch(() => "");
          const c = classifyHttp(res.status, text);
          if (res.status === 400) {
            const cause = findHeal(text, applyHeals(req.body, healed), healed);
            if (cause) {
              healed.push(cause);
              body = JSON.stringify(applyHeals(req.body, healed));
              yield { type: "degraded", cause };
              // A heal is not a transport retry: it must not use up maxTransportRetries or add backoff.
              attempt--;
              continue;
            }
          }
          if (c.transient && attempt < maxRetries) {
            await sleep(backoffMs(attempt, backoff, retryAfterMs(res.headers.get("retry-after"), opts.nowMs())), signal);
            continue;
          }
          yield { type: "error", kind: c.kind, status: res.status, message: `HTTP ${res.status}: ${text.slice(0, 256)}`, fallbackEligible: c.fallbackEligible, attempts };
          return;
        }

        // A stream already partly consumed is never retried: its deltas would arrive twice.
        try {
          if ((res.headers.get("content-type") ?? "").includes("text/event-stream") && res.body) {
            for await (const data of sseData(bodyChunks(res.body))) {
              if (data.trim() === "[DONE]") break;
              let chunk: unknown;
              try {
                chunk = JSON.parse(data);
              } catch {
                yield malformed(`invalid stream chunk: ${data.slice(0, 120)}`);
                return;
              }
              const events = wireEvents(chunk, true);
              for (const ev of events) yield withPrice(ev);
              if (events.some((ev) => ev.type === "error")) return;
            }
          } else {
            const text = await res.text();
            let parsed: unknown;
            try {
              parsed = JSON.parse(text);
            } catch (e) {
              yield malformed(`invalid_json_response: ${e instanceof Error ? e.message : String(e)}`);
              return;
            }
            for (const ev of wireEvents(parsed, false)) yield withPrice(ev);
          }
        } catch (e) {
          if (signal.aborted) {
            yield { type: "error", kind: "aborted", message: "request aborted", fallbackEligible: false, attempts };
            return;
          }
          yield { type: "error", kind: "network", message: e instanceof Error ? e.message : String(e), fallbackEligible: false, attempts };
        }
        return;
      }
    },
  };
}
